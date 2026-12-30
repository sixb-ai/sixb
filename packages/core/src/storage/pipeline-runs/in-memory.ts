import { parseSixbFailure } from "../../errors/internal"
import type { SixbFailure } from "../../errors/types"
import type { ExecutionStorage } from "../executions"
import {
  cancelLostRun,
  type CancelLostRunInput,
  type CancelRunInput,
  type CancelRunResult,
  type ClaimNextRunInput,
  type HandBackRunInput,
  handedBackRun,
  holdsRun,
  type ListLostRunsInput,
  mayFinishRun,
  newRunExecution,
  planRunCancel,
  planRunClaim,
  renewedRun,
  type RenewRunInput,
  selectClaimCandidates,
  selectLostRuns,
  type TakenRun,
  type TakeRunPlan,
} from "../run-claim"
import { InMemoryRunJoins, type RequestedRun, type RunJoinRecord } from "../run-joins"
import {
  cloneRecord,
  compareStartedAt,
  hasEmptyStatuses,
  latestStartedAtByOwnerId,
  matchesRunListDateFilters,
  paginate,
  type RunSpan,
  runSpanTimes,
  storageKey,
  toStatusSet,
} from "../run-listing"
import { PipelineRunError } from "./errors"
import { assertPipelineRunExecution } from "./provider"
import { canFinishPipelineRun } from "./transitions"
import type {
  FinishPipelineRunInput,
  FinishPipelineStepRunInput,
  ListLatestPipelineRunsInput,
  ListLatestPipelineRunsResult,
  ListPipelineRunsInput,
  ListPipelineRunSpansInput,
  ListPipelineRunsResult,
  ListPipelineStepRunsInput,
  ListPipelineStepRunsResult,
  OldestQueuedPipelineRunInput,
  PipelineRunFailureCode,
  PipelineRunRecord,
  PipelineRunStorage,
  PipelineStepRunRecord,
  PreparePipelineStepCommitInput,
  QueuePipelineRunInput,
  StartPipelineStepRunInput,
} from "./types"
import { PIPELINE_RUN_FAILURE_CODES } from "./types"

function normalizeError(
  error: SixbFailure<PipelineRunFailureCode> | undefined
): SixbFailure<PipelineRunFailureCode> | undefined {
  return error ? parseSixbFailure(error, PIPELINE_RUN_FAILURE_CODES) : undefined
}

function assertNonNegativeInteger(value: number | undefined, fieldName: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
    throw new PipelineRunError(`[Sixb] Pipeline run ${fieldName} must be a non-negative integer.`)
  }
}

export class InMemoryPipelineRunStorage implements PipelineRunStorage {
  private readonly runs = new Map<string, PipelineRunRecord>()
  private readonly steps = new Map<string, PipelineStepRunRecord>()
  readonly joins = new InMemoryRunJoins("Pipeline", PipelineRunError)

  constructor(private readonly executions: ExecutionStorage) {}

  snapshot(): InMemoryPipelineRunStorageSnapshot {
    return {
      runs: structuredClone(this.runs),
      steps: structuredClone(this.steps),
      joins: this.joins.snapshot(),
    }
  }

  restore(snapshot: InMemoryPipelineRunStorageSnapshot): void {
    this.runs.clear()
    for (const [key, record] of structuredClone(snapshot.runs)) {
      this.runs.set(key, record)
    }

    this.steps.clear()
    for (const [key, record] of structuredClone(snapshot.steps)) {
      this.steps.set(key, record)
    }

    this.joins.restore(snapshot.joins)
  }

  async queue(input: QueuePipelineRunInput): Promise<PipelineRunRecord> {
    const key = storageKey(input.projectId, input.id)
    if (this.runs.has(key)) {
      throw new PipelineRunError(
        `[Sixb] Pipeline run '${input.id}' already exists for project '${input.projectId}'.`
      )
    }
    if (
      [...this.runs.values()].some(
        (run) => run.projectId === input.projectId && run.executionId === input.executionId
      )
    ) {
      throw new PipelineRunError(
        `[Sixb] Execution '${input.executionId}' already belongs to another Pipeline run.`
      )
    }
    await assertPipelineRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
      pipelineId: input.pipelineId,
    })

    const queuedAt = new Date(input.queuedAt ?? new Date())
    const record: PipelineRunRecord = {
      id: input.id,
      projectId: input.projectId,
      executionId: input.executionId,
      pipelineId: input.pipelineId,
      status: "queued",
      attempt: 0,
      queuedAt,
    }

    this.runs.set(key, cloneRecord(record))
    return cloneRecord(record)
  }

  async claimNext(input: ClaimNextRunInput): Promise<TakenRun<PipelineRunRecord> | null> {
    const now = new Date()

    for (const candidate of selectClaimCandidates(this.runs.values(), input.projectId, now)) {
      const plan = planRunClaim(
        cloneRecord(candidate),
        { execution: newRunExecution(now), claimedAt: now },
        this.runningSibling(candidate)
      )
      if (plan.take) return this.take(candidate, plan)
    }

    return null
  }

  async renew(input: RenewRunInput): Promise<boolean> {
    const existing = this.heldRun(input)
    const renewed = existing && renewedRun(existing)
    if (!renewed) return false

    this.writeRun(renewed)
    return true
  }

  async handBack(input: HandBackRunInput): Promise<boolean> {
    const existing = this.heldRun(input)
    if (!existing) return false

    this.writeRun(handedBackRun(existing, input))
    return true
  }

  async listLost(input: ListLostRunsInput): Promise<readonly PipelineRunRecord[]> {
    return selectLostRuns(this.runs.values(), input).map((run) => cloneRecord(run))
  }

  async cancelLost(input: CancelLostRunInput): Promise<PipelineRunRecord | null> {
    const { projectId, id, error } = input
    return cancelLostRun(this.runs.get(storageKey(projectId, id)), input.lost, () =>
      this.cancelWithSteps({ projectId, id, error, cancelledAt: new Date() })
    )
  }

  async cancel(input: CancelRunInput): Promise<CancelRunResult<PipelineRunRecord>> {
    const run = this.requireExistingPipelineRun(input.projectId, input.id)
    const saving = this.runningSteps(input).find((step) => step.commitPreparedAt !== undefined)
    const outcome = planRunCancel({
      status: run.status,
      commitPreparedAt: saving?.commitPreparedAt,
    })
    if (outcome !== "cancelled") return { outcome, run: cloneRecord(run) }

    return { outcome, run: await this.cancelWithSteps(input) }
  }

  /** Ends the run and its running steps, as one write. */
  private cancelWithSteps(input: CancelRunInput): Promise<PipelineRunRecord> {
    const { projectId, id, error, cancelledAt } = input
    for (const step of this.runningSteps(input)) {
      const cancelled: PipelineStepRunRecord = {
        ...step,
        status: "cancelled",
        finishedAt: cancelledAt,
        output: undefined,
        error: normalizeError(error),
      }
      this.steps.set(storageKey(projectId, step.id), cloneRecord(cancelled))
    }

    return this.finish({ projectId, id, status: "cancelled", error, finishedAt: cancelledAt })
  }

  private runningSteps(run: { projectId: string; id: string }): readonly PipelineStepRunRecord[] {
    return [...this.steps.values()].filter(
      (step) =>
        step.projectId === run.projectId &&
        step.pipelineRunId === run.id &&
        step.status === "running"
    )
  }

  private heldRun(input: RenewRunInput): PipelineRunRecord | undefined {
    const existing = this.runs.get(storageKey(input.projectId, input.id))
    return existing?.status === "running" && existing.execution?.token === input.executionToken
      ? existing
      : undefined
  }

  async finish(input: FinishPipelineRunInput): Promise<PipelineRunRecord> {
    const existing = this.requireExistingPipelineRun(input.projectId, input.id)
    if (!canFinishPipelineRun(existing.status, input)) {
      throw new PipelineRunError(
        `[Sixb] Pipeline run '${input.id}' cannot finish from status '${existing.status}'.`
      )
    }
    if (!mayFinishRun(existing, input)) throw staleExecution(input.id)

    const base: PipelineRunRecord = {
      ...existing,
      status: input.status,
      execution: undefined,
      finishedAt: new Date(input.finishedAt ?? new Date()),
    }

    const next: PipelineRunRecord =
      input.status === "succeeded"
        ? {
            ...base,
            output: input.output ? cloneRecord(input.output) : undefined,
            error: undefined,
          }
        : {
            ...base,
            output: undefined,
            error: normalizeError(input.error),
          }

    return this.writeRun(next)
  }

  async startStep(input: StartPipelineStepRunInput): Promise<PipelineStepRunRecord> {
    const pipelineRun = this.requireRunningPipelineRun(input.projectId, input.pipelineRunId)
    if (!holdsRun(pipelineRun, input.executionToken)) throw staleExecution(input.pipelineRunId)

    if (pipelineRun.pipelineId !== input.pipelineId) {
      throw new PipelineRunError(
        `[Sixb] Pipeline step run '${input.id}' pipeline '${input.pipelineId}' does not match pipeline run '${input.pipelineRunId}' pipeline '${pipelineRun.pipelineId}'.`
      )
    }

    const key = storageKey(input.projectId, input.id)
    const earlier = this.steps.get(key)
    if (earlier && earlier.status !== "running") {
      throw new PipelineRunError(
        `[Sixb] Pipeline step run '${input.id}' already exists for project '${input.projectId}'.`
      )
    }

    const record: PipelineStepRunRecord = {
      id: input.id,
      projectId: input.projectId,
      pipelineRunId: input.pipelineRunId,
      pipelineId: input.pipelineId,
      stepId: input.stepId,
      datasetId: input.datasetId,
      mode: input.mode,
      status: "running",
      startedAt: earlier?.startedAt ?? new Date(input.startedAt ?? new Date()),
      commitPreparedAt: earlier?.commitPreparedAt,
      inputs: cloneRecord(input.inputs),
    }

    this.steps.set(key, cloneRecord(record))
    return cloneRecord(record)
  }

  async prepareStepCommit(input: PreparePipelineStepCommitInput): Promise<PipelineStepRunRecord> {
    const existing = this.requireRunningStepRun(input.projectId, input.id)
    const run = this.requireExistingPipelineRun(input.projectId, existing.pipelineRunId)
    if (run.status !== "running" || run.execution?.token !== input.executionToken) {
      throw staleExecution(existing.pipelineRunId)
    }

    const next: PipelineStepRunRecord = { ...existing, commitPreparedAt: new Date() }
    this.steps.set(storageKey(input.projectId, input.id), cloneRecord(next))
    return cloneRecord(next)
  }

  async finishStep(input: FinishPipelineStepRunInput): Promise<PipelineStepRunRecord> {
    assertNonNegativeInteger(input.rowsWritten, "rowsWritten")

    const existing = this.requireRunningStepRun(input.projectId, input.id)

    const pipelineRun = this.requireExistingPipelineRun(input.projectId, existing.pipelineRunId)
    if (!holdsRun(pipelineRun, input.executionToken)) {
      throw staleExecution(existing.pipelineRunId)
    }

    if (input.status === "succeeded" && input.output.datasetId !== existing.datasetId) {
      throw new PipelineRunError(
        `[Sixb] Pipeline step run '${input.id}' output dataset '${input.output.datasetId}' does not match '${existing.datasetId}'.`
      )
    }

    const base: PipelineStepRunRecord = {
      ...existing,
      status: input.status,
      finishedAt: new Date(input.finishedAt ?? new Date()),
      rowsWritten: input.rowsWritten ?? existing.rowsWritten,
    }

    const next: PipelineStepRunRecord =
      input.status === "succeeded"
        ? {
            ...base,
            output: cloneRecord(input.output),
            error: undefined,
          }
        : {
            ...base,
            output: undefined,
            error: normalizeError(input.error),
          }

    this.steps.set(storageKey(input.projectId, input.id), cloneRecord(next))
    return cloneRecord(next)
  }

  async getById(params: { projectId: string; id: string }): Promise<PipelineRunRecord | null> {
    const record = this.runs.get(storageKey(params.projectId, params.id))
    return record ? cloneRecord(record) : null
  }

  async list(input: ListPipelineRunsInput): Promise<ListPipelineRunsResult> {
    const { page, total, hasMore } = paginate(this.matching(input), input)

    return { runs: page.map(cloneRecord), hasMore, total }
  }

  async listSpans(input: ListPipelineRunSpansInput): Promise<readonly RunSpan[]> {
    return this.matching(input)
      .slice(0, input.limit)
      .map((run) => ({
        definitionId: run.pipelineId,
        ...runSpanTimes(run),
      }))
  }

  /** The runs `input` matches, in its order and before its page. */
  private matching(input: ListPipelineRunsInput): readonly PipelineRunRecord[] {
    if (hasEmptyStatuses(input) || input.pipelineIds?.length === 0) {
      return []
    }

    const order = input.order ?? "desc"
    const statuses = toStatusSet(input.statuses)
    const pipelineIds = input.pipelineIds ? new Set(input.pipelineIds) : null
    return [...this.runs.values()]
      .filter((record) => record.projectId === input.projectId)
      .filter((record) => (input.pipelineId ? record.pipelineId === input.pipelineId : true))
      .filter((record) => (pipelineIds ? pipelineIds.has(record.pipelineId) : true))
      .filter((record) =>
        matchesRunListDateFilters(record, {
          statuses,
          startedAfter: input.startedAfter,
          startedBefore: input.startedBefore,
        })
      )
      .sort((left, right) => compareStartedAt(left, right, order))
  }

  async listLatestByPipelineIds(
    input: ListLatestPipelineRunsInput
  ): Promise<ListLatestPipelineRunsResult> {
    const runs = latestStartedAtByOwnerId(
      [...this.runs.values()].filter(
        (record) => record.projectId === input.projectId && record.status !== input.excludedStatus
      ),
      input.pipelineIds,
      (record) => record.pipelineId
    )

    return {
      runs: runs.map(cloneRecord),
    }
  }

  async listSteps(input: ListPipelineStepRunsInput): Promise<ListPipelineStepRunsResult> {
    if (hasEmptyStatuses(input)) {
      return {
        steps: [],
        hasMore: false,
        total: 0,
      }
    }

    const order = input.order ?? "desc"
    const statuses = toStatusSet(input.statuses)
    const filtered = [...this.steps.values()]
      .filter((record) => record.projectId === input.projectId)
      .filter((record) =>
        input.pipelineRunId ? record.pipelineRunId === input.pipelineRunId : true
      )
      .filter((record) => input.pipelineRunIds?.includes(record.pipelineRunId) ?? true)
      .filter((record) => (input.pipelineId ? record.pipelineId === input.pipelineId : true))
      .filter((record) => (input.stepId ? record.stepId === input.stepId : true))
      .filter((record) => (input.datasetId ? record.datasetId === input.datasetId : true))
      .filter((record) =>
        matchesRunListDateFilters(record, {
          statuses,
          startedAfter: input.startedAfter,
          startedBefore: input.startedBefore,
        })
      )
      .sort((left, right) => compareStartedAt(left, right, order))

    const { page, total, hasMore } = paginate(filtered, input)

    return {
      steps: page.map(cloneRecord),
      hasMore,
      total,
    }
  }

  async oldestQueued(input: OldestQueuedPipelineRunInput): Promise<PipelineRunRecord | null> {
    const [oldest] = [...this.runs.values()]
      .filter(
        (record) =>
          record.projectId === input.projectId &&
          record.pipelineId === input.pipelineId &&
          record.status === "queued" &&
          record.queuedAt.getTime() > input.queuedAfter.getTime()
      )
      .sort(compareQueuedAt)

    return oldest ? cloneRecord(oldest) : null
  }

  // One transaction runs at a time here: nothing else can be admitted meanwhile.
  async lockRunId(_params: { projectId: string; id: string }): Promise<void> {}

  async getRequested(params: {
    projectId: string
    id: string
  }): Promise<RequestedRun<PipelineRunRecord>> {
    return {
      run: await this.getById(params),
      join: await this.joins.get({ projectId: params.projectId, runId: params.id }),
    }
  }

  private requireExistingPipelineRun(projectId: string, id: string): PipelineRunRecord {
    const record = this.runs.get(storageKey(projectId, id))
    if (!record) {
      throw new PipelineRunError(
        `[Sixb] Pipeline run '${id}' not found for project '${projectId}'.`
      )
    }

    return record
  }

  private runningSibling(run: PipelineRunRecord): PipelineRunRecord | undefined {
    return [...this.runs.values()].find(
      (other) =>
        other.projectId === run.projectId &&
        other.pipelineId === run.pipelineId &&
        other.id !== run.id &&
        other.status === "running" &&
        other.execution !== undefined
    )
  }

  private take(run: PipelineRunRecord, plan: TakeRunPlan): TakenRun<PipelineRunRecord> {
    const { outcome, startedAt, attempt, execution } = plan

    return {
      outcome,
      run: this.writeRun({
        ...run,
        status: "running",
        startedAt,
        attempt,
        execution,
        availableAt: undefined,
        error: undefined,
      }),
    }
  }

  private writeRun(run: PipelineRunRecord): PipelineRunRecord {
    this.runs.set(storageKey(run.projectId, run.id), cloneRecord(run))
    return cloneRecord(run)
  }

  private requireRunningPipelineRun(projectId: string, id: string): PipelineRunRecord {
    const record = this.requireExistingPipelineRun(projectId, id)
    if (record.status !== "running") {
      throw new PipelineRunError(
        `[Sixb] Pipeline run '${id}' for project '${projectId}' is already terminal.`
      )
    }

    return record
  }

  private requireRunningStepRun(projectId: string, id: string): PipelineStepRunRecord {
    const record = this.steps.get(storageKey(projectId, id))
    if (!record) {
      throw new PipelineRunError(
        `[Sixb] Pipeline step run '${id}' not found for project '${projectId}'.`
      )
    }

    if (record.status !== "running") {
      throw new PipelineRunError(
        `[Sixb] Pipeline step run '${id}' for project '${projectId}' is already terminal.`
      )
    }

    return record
  }
}

function staleExecution(id: string): PipelineRunError {
  return new PipelineRunError(
    `[Sixb] Execution token is no longer current on pipeline run '${id}'.`
  )
}

function compareQueuedAt(left: PipelineRunRecord, right: PipelineRunRecord): number {
  const byTime = left.queuedAt.getTime() - right.queuedAt.getTime()
  if (byTime !== 0) return byTime

  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

export interface InMemoryPipelineRunStorageSnapshot {
  readonly runs: Map<string, PipelineRunRecord>
  readonly steps: Map<string, PipelineStepRunRecord>
  readonly joins: Map<string, RunJoinRecord>
}
