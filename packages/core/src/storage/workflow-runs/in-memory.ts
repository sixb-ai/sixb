import { parseSixbFailure } from "../../errors/internal"
import type { SixbFailure } from "../../errors/types"
import type { AgentRunFailureCode } from "../agents"
import { AGENT_RUN_FAILURE_CODES } from "../agents"
import type { ExecutionStorage } from "../executions"
import {
  type ClaimNextRunInput,
  type CountReadyInput,
  cancelLostRun,
  type HandBackRunInput,
  handedBackRun,
  holdsRun,
  isClaimableBy,
  isRetry,
  mayFinishRun,
  newRunExecution,
  type ReadyCount,
  type RenewRunInput,
  readySince,
  renewedRun,
  type TakenRun,
  tallyReady,
} from "../run-claim"
import {
  cloneRecord,
  compareStartedAt,
  hasEmptyStatuses,
  latestStartedAtByOwnerId,
  matchesRunListDateFilters,
  paginate,
  storageKey,
  toStatusSet,
} from "../run-listing"
import { withEarlierError } from "./attempts"
import { WorkflowReplacedChildRetriedError, WorkflowRunError } from "./errors"
import {
  assertMayRetryRun,
  assertQueuesChildren,
  assertWorkflowAgentNodeRunExecution,
  assertWorkflowRunExecution,
  compareQueued,
  countWorkflowChildren,
  isAheadInKey,
  isInLine,
  lastEnd,
  planWorkflowRunClaim,
  selectLostWorkflowRuns,
  type WorkflowRunClaimInput,
  workflowRunConcurrencyLimit,
  workflowRunReadyAt,
} from "./provider"
import type {
  CancelLostWorkflowRunInput,
  CancelledWorkflowRun,
  CancelQueuedWorkflowChildRunsInput,
  CancelWorkflowAgentNodeRunInput,
  CancelWorkflowRunInput,
  ClaimNextWorkflowRunInput,
  CountReadyWorkflowRunsInput,
  CreateWorkflowAgentNodeRunInput,
  FinishWorkflowAgentNodeRunInput,
  FinishWorkflowNodeRunInput,
  FinishWorkflowRunInput,
  HandBackWorkflowAgentNodeRunInput,
  ListDueWorkflowRunsInput,
  ListLatestWorkflowRunsInput,
  ListLatestWorkflowRunsResult,
  ListLostWorkflowRunsInput,
  ListWorkflowAgentNodeRunsInput,
  ListWorkflowAgentNodeRunsResult,
  ListWorkflowNodeRunsInput,
  ListWorkflowNodeRunsResult,
  ListWorkflowRunsInput,
  ListWorkflowRunsResult,
  LostWorkflowRunRecord,
  ParkedWorkflowRun,
  ParkWorkflowRunInput,
  QueueWorkflowChildRunsInput,
  QueueWorkflowRunInput,
  RecordWorkflowRunDefinitionInput,
  RecordWorkflowRunJoinInput,
  RegisterWorkflowDefinitionsInput,
  RenewWorkflowAgentNodeRunInput,
  RestartWorkflowNodeRunInput,
  ResumedWorkflowRun,
  ResumeWorkflowNodeRunInput,
  ResumeWorkflowRunInput,
  RetryWorkflowNodeRunInput,
  RetryWorkflowRunInput,
  StartWorkflowNodeRunInput,
  WakeWorkflowRunInput,
  WokenWorkflowRun,
  WorkflowAgentNodeRunRecord,
  WorkflowAgentNodeRunStorage,
  WorkflowChildRunStorage,
  WorkflowConcurrencyKeyInput,
  WorkflowDefinitionRecord,
  WorkflowDefinitionStorage,
  WorkflowNodeRunRecord,
  WorkflowNodeRunStorage,
  WorkflowRunFailureCode,
  WorkflowRunJoinRecord,
  WorkflowRunJoinStorage,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "./types"
import { WORKFLOW_RUN_FAILURE_CODES } from "./types"
import {
  assertCancelSawNodes,
  LEGACY_WAIT_REASON,
  parkWakeAt,
  planWake,
  planWorkflowRunResume,
} from "./wait"

function normalizeFailure(
  failure: SixbFailure<WorkflowRunFailureCode> | undefined
): SixbFailure<WorkflowRunFailureCode> | undefined {
  return failure ? parseSixbFailure(failure, WORKFLOW_RUN_FAILURE_CODES) : undefined
}

function normalizeAgentFailure(
  failure: SixbFailure<AgentRunFailureCode> | undefined
): SixbFailure<AgentRunFailureCode> | undefined {
  return failure ? parseSixbFailure(failure, AGENT_RUN_FAILURE_CODES) : undefined
}

function inKey(run: WorkflowRunRecord, key: WorkflowConcurrencyKeyInput): boolean {
  return (
    run.projectId === key.projectId &&
    run.workflowId === key.workflowId &&
    run.concurrencyKey === key.concurrencyKey
  )
}

function isActiveRun(run: Pick<WorkflowRunRecord, "status">): boolean {
  return run.status === "queued" || run.status === "running" || run.status === "waiting"
}

function assertNonNegativeInteger(value: number, fieldName: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new WorkflowRunError(`[Sixb] Workflow run ${fieldName} must be a non-negative integer.`)
  }
}

export class InMemoryWorkflowRunStorage implements WorkflowRunStorage {
  readonly nodes: InMemoryWorkflowNodeRunStorage
  readonly agentNodes: InMemoryWorkflowAgentNodeRunStorage
  readonly definitions = new InMemoryWorkflowDefinitionStorage()
  readonly joins = new InMemoryWorkflowRunJoinStorage()
  readonly children: WorkflowChildRunStorage = {
    queue: async (input) => this.queueChildren(input),
    count: async (params) => countWorkflowChildren(this.childrenOf(params)),
    admitted: async (params) => this.admittedChildren(params),
    cancelQueued: async (input) => this.cancelQueuedChildren(input),
    listOrphaned: async (params) => this.listOrphanedChildren(params),
  }

  private readonly runs = new Map<string, WorkflowRunRecord>()
  /** Wakes that landed while their run was running, for the node it parks on next. */
  private readonly keptWakes = new Map<string, KeptWake>()

  constructor(private readonly executions: ExecutionStorage) {
    this.nodes = new InMemoryWorkflowNodeRunStorage({
      requireRunningWorkflowRun: (projectId, id) => this.requireRunningWorkflowRun(projectId, id),
      assertExecutionOwnership: (projectId, id, token) =>
        this.assertExecutionOwnership(projectId, id, token),
      recordCurrentNode: (projectId, id, nodeIndex) =>
        this.recordCurrentNode(projectId, id, nodeIndex),
    })
    this.agentNodes = new InMemoryWorkflowAgentNodeRunStorage(
      {
        requireAgentNodeRun: (projectId, id) => this.nodes.requireAgentNodeRun(projectId, id),
        requireWorkflowRun: (projectId, id) => this.requireExistingWorkflowRun(projectId, id),
      },
      this.executions
    )
  }

  snapshot(): InMemoryWorkflowRunStorageSnapshot {
    return {
      runs: structuredClone(this.runs),
      keptWakes: structuredClone(this.keptWakes),
      nodes: this.nodes.snapshot(),
      agentNodes: this.agentNodes.snapshot(),
      definitions: this.definitions.snapshot(),
      joins: this.joins.snapshot(),
    }
  }

  restore(snapshot: InMemoryWorkflowRunStorageSnapshot): void {
    this.runs.clear()
    for (const [key, record] of structuredClone(snapshot.runs)) {
      this.runs.set(key, record)
    }
    this.keptWakes.clear()
    for (const [key, wake] of structuredClone(snapshot.keptWakes)) this.keptWakes.set(key, wake)
    this.nodes.restore(snapshot.nodes)
    this.agentNodes.restore(snapshot.agentNodes)
    this.definitions.restore(snapshot.definitions)
    this.joins.restore(snapshot.joins)
  }

  async queue(input: QueueWorkflowRunInput): Promise<WorkflowRunRecord> {
    const key = storageKey(input.projectId, input.id)
    if (this.runs.has(key)) {
      throw new WorkflowRunError(
        `[Sixb] Workflow run '${input.id}' already exists for project '${input.projectId}'.`
      )
    }
    if (
      [...this.runs.values()].some(
        (run) => run.projectId === input.projectId && run.executionId === input.executionId
      )
    ) {
      throw new WorkflowRunError(
        `[Sixb] Execution '${input.executionId}' already belongs to another workflow run.`
      )
    }
    await assertWorkflowRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
      workflowId: input.workflowId,
    })

    const queuedAt = new Date(input.queuedAt ?? new Date())
    const record: WorkflowRunRecord = {
      id: input.id,
      projectId: input.projectId,
      executionId: input.executionId,
      workflowId: input.workflowId,
      status: "queued",
      input: cloneRecord(input.input),
      queuedAt,
      startedAt: queuedAt,
      attempt: 0,
      ...(input.concurrencyKey === undefined ? {} : { concurrencyKey: input.concurrencyKey }),
    }

    this.runs.set(key, cloneRecord(record))
    return cloneRecord(record)
  }

  async claimNext(input: ClaimNextWorkflowRunInput): Promise<TakenRun<WorkflowRunRecord> | null> {
    const now = new Date()

    for (const { run } of this.readyRuns(input, now)) {
      const taken = this.claim(run, this.claimInput(input, run, now))
      if (taken) return taken
    }

    return null
  }

  /** The runs `claimNext` would take one of, each decided as its claim decides it. */
  async countReady(input: CountReadyWorkflowRunsInput): Promise<readonly ReadyCount[]> {
    const now = new Date()
    const ready = this.readyRuns(input, now).filter(
      ({ run }) => this.planClaim(run, this.claimInput(input, run, now)).take
    )

    return tallyReady(
      ready.map(({ run, readyAt }) => ({
        group: run.id,
        readySince: readySince({ ...run, queuedAt: readyAt }),
        retry: isRetry(run),
      })),
      input,
      now
    )
  }

  /** `claimNext`'s candidates, earliest ready first: `workflowRunReadyAt` says when each became so. */
  private readyRuns(
    input: Pick<
      ClaimNextWorkflowRunInput,
      "projectId" | "definitionHashes" | "size" | "firstTryOnly"
    >,
    now: Date
  ): readonly { readonly run: WorkflowRunRecord; readonly readyAt: Date }[] {
    const runs = [...this.runs.values()].filter((run) => run.projectId === input.projectId)
    const keyOf = (run: WorkflowRunRecord) => JSON.stringify([run.workflowId, run.concurrencyKey])
    const keyEnds = new Map<string, WorkflowRunRecord[]>()
    for (const run of runs) {
      if (run.concurrencyKey === undefined || !run.finishedAt) continue
      keyEnds.set(keyOf(run), [...(keyEnds.get(keyOf(run)) ?? []), run])
    }

    return runs
      .flatMap((run) => {
        if (!input.definitionHashes.has(run.workflowId) || !isClaimableBy(run, input)) return []

        const ends = run.concurrencyKey === undefined ? undefined : keyEnds.get(keyOf(run))
        const readyAt = workflowRunReadyAt(run, now, ends && lastEnd(ends))
        return readyAt ? [{ run, readyAt }] : []
      })
      .sort(
        (left, right) =>
          left.readyAt.getTime() - right.readyAt.getTime() || compareQueued(left.run, right.run)
      )
  }

  private claimInput(
    input: Pick<ClaimNextWorkflowRunInput, "projectId" | "definitionHashes" | "concurrencyLimits">,
    run: WorkflowRunRecord,
    now: Date
  ): WorkflowRunClaimInput {
    return { ...input, id: run.id, execution: newRunExecution(now), claimedAt: now }
  }

  async renew(input: RenewRunInput): Promise<boolean> {
    const run = this.heldBy(input)
    const renewed = run && renewedRun(run)
    if (!renewed) return false

    this.runs.set(storageKey(input.projectId, input.id), cloneRecord(renewed))
    return true
  }

  async handBack(input: HandBackRunInput): Promise<boolean> {
    const run = this.heldBy(input)
    if (!run) return false

    this.runs.set(storageKey(input.projectId, input.id), cloneRecord(handedBackRun(run, input)))
    return true
  }

  /** The run a claim's token holds: running, or taken as it waits. */
  private heldBy(input: RenewRunInput): WorkflowRunRecord | undefined {
    const run = this.runs.get(storageKey(input.projectId, input.id))
    if (run?.status !== "running" && run?.status !== "waiting") return undefined

    return run.execution?.token === input.executionToken ? run : undefined
  }

  private claim(
    existing: WorkflowRunRecord,
    input: WorkflowRunClaimInput
  ): TakenRun<WorkflowRunRecord> | null {
    const plan = this.planClaim(existing, input)
    if (!plan.take) return null

    const { outcome, status, startedAt, attempt, execution, definitionHash } = plan
    const run: WorkflowRunRecord = {
      ...existing,
      status,
      startedAt,
      finishedAt: undefined,
      attempt,
      execution: cloneRecord(execution),
      availableAt: undefined,
      error: undefined,
      ...(definitionHash === undefined ? {} : { definitionHash }),
    }

    this.runs.set(storageKey(input.projectId, input.id), cloneRecord(run))
    return { outcome, run: cloneRecord(run) }
  }

  /** What a claim of `existing` would write, read beside the runs ahead of it and its parent. */
  private planClaim(existing: WorkflowRunRecord, input: WorkflowRunClaimInput) {
    const limit = workflowRunConcurrencyLimit(existing, input)
    const ahead = limit === undefined ? [] : this.runsAhead(existing).slice(0, limit)

    const parent =
      existing.parentRunId === undefined
        ? undefined
        : (this.runs.get(storageKey(input.projectId, existing.parentRunId)) ?? null)

    return planWorkflowRunClaim(cloneRecord(existing), input, ahead, parent)
  }

  async listLost(input: ListLostWorkflowRunsInput): Promise<readonly LostWorkflowRunRecord[]> {
    return selectLostWorkflowRuns(this.runs.values(), input).map((run) => cloneRecord(run))
  }

  async oldestQueued(
    input: WorkflowConcurrencyKeyInput & { readonly joinable?: boolean }
  ): Promise<WorkflowRunRecord | null> {
    const [oldest] = [...this.runs.values()]
      .filter((run) => run.status === "queued" && isInLine(run) && inKey(run, input))
      .filter(
        (run) =>
          !input.joinable || (run.parentRunId === undefined && run.currentNodeIndex === undefined)
      )
      .sort(compareQueued)

    return oldest ? cloneRecord(oldest) : null
  }

  async getRequested(params: { projectId: string; id: string }) {
    const [run, join] = await Promise.all([
      this.getById(params),
      this.joins.get({ ...params, runId: params.id }),
    ])
    return { run, join }
  }

  /** A transaction here runs alone. */
  async lockRunId(_params: { projectId: string; id: string }): Promise<void> {}

  async countAhead(params: { projectId: string; id: string }): Promise<number> {
    const run = this.runs.get(storageKey(params.projectId, params.id))
    if (run?.status !== "queued" || run.concurrencyKey === undefined) return 0

    return this.runsAhead(run).length
  }

  /**
   * The runs of a queued run's key that come before it: those in progress, then the ones queued
   * before it, in no order among them. A claim only counts them, and names the first as `sibling`.
   */
  private runsAhead(run: WorkflowRunRecord): readonly WorkflowRunRecord[] {
    const { concurrencyKey } = run
    if (concurrencyKey === undefined) return []

    const key = { projectId: run.projectId, workflowId: run.workflowId, concurrencyKey }
    return [...this.runs.values()]
      .filter((other) => inKey(other, key) && isAheadInKey(other, run))
      .sort((left, right) => Number(left.status === "queued") - Number(right.status === "queued"))
      .map((other) => cloneRecord(other))
  }

  private childrenOf(params: {
    readonly projectId: string
    readonly parentNodeRunId: string
  }): WorkflowRunRecord[] {
    return [...this.runs.values()].filter(
      (run) => run.projectId === params.projectId && run.parentNodeRunId === params.parentNodeRunId
    )
  }

  private async queueChildren(
    input: QueueWorkflowChildRunsInput
  ): Promise<readonly WorkflowRunRecord[]> {
    assertQueuesChildren(this.runs.get(storageKey(input.projectId, input.parentRunId)), input)

    const queuedAt = new Date(input.queuedAt ?? new Date())
    const queued: WorkflowRunRecord[] = []
    this.assertReplacesEndedChildren(input)

    for (const child of input.runs) {
      const { replaces, ...request } = child
      if (replaces !== undefined) this.detachReplacedChild(input, replaces)

      const run = await this.queue({ ...request, projectId: input.projectId, queuedAt })
      const linked: WorkflowRunRecord = {
        ...run,
        parentRunId: input.parentRunId,
        parentNodeRunId: input.parentNodeRunId,
        ...(child.itemIndex === undefined ? {} : { itemIndex: child.itemIndex }),
        ...(input.siblingLimit === undefined ? {} : { siblingLimit: input.siblingLimit }),
      }

      this.runs.set(storageKey(input.projectId, run.id), cloneRecord(linked))
      queued.push(linked)
    }

    if (input.siblingLimit !== undefined) {
      this.admitChildren(input.projectId, input.parentNodeRunId, input.siblingLimit, queuedAt)
    }

    return queued.map((run) => cloneRecord(this.requireExistingWorkflowRun(run.projectId, run.id)))
  }

  /** Before anything is written: a child a retry of its own took up again is not replaced. */
  private assertReplacesEndedChildren(input: QueueWorkflowChildRunsInput): void {
    const retried = input.runs.flatMap(({ replaces }) => {
      const replaced =
        replaces === undefined ? undefined : this.runs.get(storageKey(input.projectId, replaces))
      return replaced?.parentNodeRunId === input.parentNodeRunId && isActiveRun(replaced)
        ? [replaced.id]
        : []
    })
    if (retried.length === 0) return

    throw new WorkflowReplacedChildRetriedError({
      parentNodeRunId: input.parentNodeRunId,
      runIds: retried,
    })
  }

  /** An ended child of the node a retry restarted leaves it, for the child that replaces it. */
  private detachReplacedChild(input: QueueWorkflowChildRunsInput, id: string): void {
    const key = storageKey(input.projectId, id)
    const replaced = this.runs.get(key)

    if (replaced?.parentNodeRunId !== input.parentNodeRunId || isActiveRun(replaced)) {
      throw new WorkflowRunError(
        `[Sixb] Workflow run '${id}' is not an ended child of node run '${input.parentNodeRunId}', so no child replaces it.`
      )
    }

    const { parentNodeRunId: _detached, ...detached } = replaced
    this.runs.set(key, cloneRecord(detached))
  }

  /** Admits a node's next queued children, in item order, as many as its limit leaves room for. */
  private admitChildren(
    projectId: string,
    parentNodeRunId: string,
    limit: number,
    admittedAt: Date
  ): void {
    const children = this.childrenOf({ projectId, parentNodeRunId })
    const admitted = children.filter((child) => child.admittedAt && isActiveRun(child)).length

    const next = children
      .filter((child) => child.status === "queued" && child.admittedAt === undefined)
      .sort((left, right) => (left.itemIndex ?? 0) - (right.itemIndex ?? 0))
      .slice(0, Math.max(limit - admitted, 0))

    for (const child of next) {
      this.runs.set(storageKey(projectId, child.id), {
        ...child,
        admittedAt: new Date(admittedAt),
      })
    }
  }

  private admittedChildren(params: {
    readonly projectId: string
    readonly parentNodeRunId: string
    readonly admittedAt: Date
  }): readonly WorkflowRunRecord[] {
    return this.childrenOf(params)
      .filter(
        (child) =>
          child.status === "queued" && child.admittedAt?.getTime() === params.admittedAt.getTime()
      )
      .sort((left, right) => (left.itemIndex ?? 0) - (right.itemIndex ?? 0))
      .map((child) => cloneRecord(child))
  }

  private async cancelQueuedChildren(
    input: CancelQueuedWorkflowChildRunsInput
  ): Promise<readonly WorkflowRunRecord[]> {
    const queued = [...this.runs.values()]
      .filter(
        (run) =>
          run.projectId === input.projectId &&
          run.parentRunId === input.parentRunId &&
          run.status === "queued"
      )
      .sort((left, right) => (left.itemIndex ?? 0) - (right.itemIndex ?? 0))
      .slice(0, input.limit)

    const cancelled: WorkflowRunRecord[] = []
    for (const run of queued) {
      cancelled.push(
        await this.finish({
          projectId: input.projectId,
          id: run.id,
          status: "cancelled",
          ...(input.cancelledAt ? { finishedAt: input.cancelledAt } : {}),
          ...(input.error ? { error: input.error } : {}),
        })
      )
    }

    return cancelled
  }

  private listOrphanedChildren(params: {
    readonly projectId: string
    readonly limit: number
  }): readonly WorkflowRunRecord[] {
    return [...this.runs.values()]
      .filter((run) => {
        if (run.projectId !== params.projectId || run.parentRunId === undefined) return false
        if (!isActiveRun(run)) return false

        const parent = this.runs.get(storageKey(run.projectId, run.parentRunId))
        return parent === undefined || !isActiveRun(parent)
      })
      .slice(0, params.limit)
      .map((run) => cloneRecord(run))
  }

  /**
   * A child that ended, as part of its end: while its parent is active, it admits the node's next
   * queued children it makes room for, and the last child's end makes the parent due, which a
   * parent still running keeps for its park.
   */
  private async settleEndedChild(run: WorkflowRunRecord): Promise<void> {
    const { parentRunId, parentNodeRunId } = run
    if (parentRunId === undefined || parentNodeRunId === undefined) return

    const parent = this.runs.get(storageKey(run.projectId, parentRunId))
    if (!parent || !isActiveRun(parent) || parent.status === "queued") return

    if (run.siblingLimit !== undefined) {
      this.admitChildren(
        run.projectId,
        parentNodeRunId,
        run.siblingLimit,
        run.finishedAt ?? new Date()
      )
    }

    const children = this.childrenOf({ projectId: run.projectId, parentNodeRunId })
    if (children.some(isActiveRun)) return

    await this.wake({ projectId: run.projectId, id: parentRunId, nodeRunId: parentNodeRunId })
  }

  /**
   * Read and ended with no `await` between, so no claim can take the run in between. A queued run is
   * judged as `listLost` judges it, from when its key had room for it.
   */
  async cancelLost(input: CancelLostWorkflowRunInput): Promise<WorkflowRunRecord | null> {
    const { projectId, id, error } = input
    const lost = selectLostWorkflowRuns(this.runs.values(), {
      ...input.lost,
      projectId,
      limit: Number.MAX_SAFE_INTEGER,
      ...(input.concurrencyLimits ? { concurrencyLimits: input.concurrencyLimits } : {}),
    }).find((run) => run.id === id)

    return cancelLostRun(lost, input.lost, () => {
      // Its active nodes end with it, as one write.
      const finishedAt = new Date()
      this.nodes.cancelActive({ projectId, workflowRunId: id, cancelledAt: finishedAt, error })
      return this.finish({ projectId, id, status: "cancelled", error, finishedAt })
    })
  }

  async finish(input: FinishWorkflowRunInput): Promise<WorkflowRunRecord> {
    const existing = this.requireFinishableWorkflowRun(input)
    if (!mayFinishRun(existing, input)) throw this.staleExecution(existing.id)
    const base: WorkflowRunRecord = {
      ...existing,
      status: input.status,
      finishedAt: new Date(input.finishedAt ?? new Date()),
      execution: undefined,
      wait: undefined,
    }

    const next: WorkflowRunRecord =
      input.status === "succeeded"
        ? {
            ...base,
            output: cloneRecord(input.output),
            error: undefined,
          }
        : {
            ...base,
            output: undefined,
            error: normalizeFailure(input.error),
          }

    this.runs.set(storageKey(input.projectId, input.id), cloneRecord(next))
    this.keptWakes.delete(storageKey(input.projectId, input.id))
    await this.settleEndedChild(next)
    return cloneRecord(next)
  }

  async park(input: ParkWorkflowRunInput): Promise<ParkedWorkflowRun> {
    const key = storageKey(input.projectId, input.id)
    const existing = this.requireRunningWorkflowRun(input.projectId, input.id)
    this.assertRecordExecutionOwnership(existing, input.executionToken)

    const node = this.nodes.park({
      projectId: input.projectId,
      id: input.nodeRunId,
      workflowRunId: input.id,
    })

    const wakeAt = parkWakeAt(this.keptWakes.get(key) ?? {}, input)
    const run: WorkflowRunRecord = {
      ...existing,
      status: "waiting",
      finishedAt: undefined,
      error: undefined,
      execution: undefined,
      wait: {
        reason: input.reason,
        nodeRunId: input.nodeRunId,
        ...(wakeAt ? { wakeAt: new Date(wakeAt) } : {}),
      },
    }

    this.runs.set(key, cloneRecord(run))
    this.keptWakes.delete(key)
    return { run: cloneRecord(run), node }
  }

  async wake(input: WakeWorkflowRunInput): Promise<WokenWorkflowRun | null> {
    const key = storageKey(input.projectId, input.id)
    const existing = this.requireExistingWorkflowRun(input.projectId, input.id)
    const kept = this.keptWakes.get(key)

    const plan = planWake(
      {
        status: existing.status,
        nodeRunId: existing.wait?.nodeRunId ?? kept?.nodeRunId,
        wakeAt: existing.wait?.wakeAt ?? kept?.wakeAt,
      },
      input
    )
    if (!plan) return null

    if (existing.status === "running") {
      this.keptWakes.set(key, { nodeRunId: input.nodeRunId, wakeAt: new Date(plan.wakeAt) })
      return { run: cloneRecord(existing), earlier: plan.earlier }
    }

    const run: WorkflowRunRecord = {
      ...existing,
      wait: {
        reason: existing.wait?.reason ?? LEGACY_WAIT_REASON,
        nodeRunId: input.nodeRunId,
        wakeAt: new Date(plan.wakeAt),
      },
    }

    this.runs.set(key, cloneRecord(run))
    return { run: cloneRecord(run), earlier: plan.earlier }
  }

  async cancel(input: CancelWorkflowRunInput): Promise<CancelledWorkflowRun> {
    const existing = this.requireExistingWorkflowRun(input.projectId, input.id)
    if (existing.status === "succeeded" || existing.status === "failed") {
      throw new WorkflowRunError(
        `[Sixb] Workflow run '${input.id}' for project '${input.projectId}' cannot be cancelled from status '${existing.status}'.`
      )
    }

    assertCancelSawNodes(input, this.nodes.activeIds(input.projectId, input.id))

    const cancelledAt = new Date(input.cancelledAt ?? new Date())
    const run = await this.finish({
      projectId: input.projectId,
      id: input.id,
      status: "cancelled",
      finishedAt: cancelledAt,
      ...(input.error ? { error: input.error } : {}),
    })

    const nodes = this.nodes.cancelActive({
      projectId: input.projectId,
      workflowRunId: input.id,
      cancelledAt,
      ...(input.error ? { error: normalizeFailure(input.error) } : {}),
    })

    return { run, nodes }
  }

  async retry(input: RetryWorkflowRunInput): Promise<WorkflowRunRecord> {
    assertNonNegativeInteger(input.nodeIndex, "nodeIndex")
    const key = storageKey(input.projectId, input.id)
    const existing = this.requireExistingWorkflowRun(input.projectId, input.id)

    const { parentRunId, parentNodeRunId } = existing
    assertMayRetryRun({
      run: existing,
      parent:
        parentRunId === undefined
          ? undefined
          : (this.runs.get(storageKey(input.projectId, parentRunId)) ?? null),
      parentNode:
        parentNodeRunId === undefined
          ? undefined
          : await this.nodes.getById({ projectId: input.projectId, id: parentNodeRunId }),
      siblingsActive:
        parentNodeRunId === undefined
          ? 0
          : this.childrenOf({ projectId: input.projectId, parentNodeRunId }).filter(isActiveRun)
              .length,
      activeChildren: [...this.runs.values()].filter(
        (run) =>
          run.projectId === input.projectId && run.parentRunId === input.id && isActiveRun(run)
      ).length,
    })

    const retriedAt = new Date(input.retriedAt ?? new Date())
    const {
      finishedAt: _finishedAt,
      error: _error,
      output: _output,
      execution: _execution,
      wait: _wait,
      admittedAt: _admittedAt,
      availableAt: _availableAt,
      ...kept
    } = existing
    const run: WorkflowRunRecord = {
      ...kept,
      status: "queued",
      queuedAt: retriedAt,
      attempt: 0,
      currentNodeIndex: input.nodeIndex,
    }
    this.runs.set(key, cloneRecord(run))
    this.nodes.requestRestart(input.projectId, input.id, input.nodeIndex, retriedAt)

    // A `.forEach()` child takes its turn among its node's children again.
    if (parentNodeRunId !== undefined && run.siblingLimit !== undefined) {
      this.admitChildren(input.projectId, parentNodeRunId, run.siblingLimit, retriedAt)
    }

    return cloneRecord(this.requireExistingWorkflowRun(input.projectId, input.id))
  }

  async listDue(input: ListDueWorkflowRunsInput): Promise<readonly WorkflowRunRecord[]> {
    return [...this.runs.values()]
      .filter((run) => run.projectId === input.projectId && run.status === "waiting")
      .flatMap((run) => {
        const wakeAt = run.wait?.wakeAt
        return wakeAt && wakeAt.getTime() <= input.dueBy.getTime() ? [{ run, wakeAt }] : []
      })
      .sort((left, right) => left.wakeAt.getTime() - right.wakeAt.getTime())
      .slice(0, input.limit)
      .map(({ run }) => cloneRecord(run))
  }

  async resume(input: ResumeWorkflowRunInput): Promise<ResumedWorkflowRun> {
    const existing = this.requireExistingWorkflowRun(input.projectId, input.id)

    const plan = planWorkflowRunResume(cloneRecord(existing), input)
    if (plan.outcome !== "resume") return plan

    const run: WorkflowRunRecord = {
      ...existing,
      status: "running",
      finishedAt: undefined,
      error: undefined,
      attempt: 1,
      execution: input.execution ? cloneRecord(input.execution) : undefined,
      wait: undefined,
      ...(input.definitionHash === undefined ? {} : { definitionHash: input.definitionHash }),
    }

    this.runs.set(storageKey(input.projectId, input.id), cloneRecord(run))
    this.keptWakes.delete(storageKey(input.projectId, input.id))
    return { outcome: "resumed", run: cloneRecord(run) }
  }

  async recordDefinition(input: RecordWorkflowRunDefinitionInput): Promise<WorkflowRunRecord> {
    const existing = this.runs.get(storageKey(input.projectId, input.id))
    if (existing?.status !== "running" || existing.execution?.token !== input.executionToken) {
      throw this.staleExecution(input.id)
    }

    const next: WorkflowRunRecord = { ...existing, definitionHash: input.definitionHash }
    this.runs.set(storageKey(input.projectId, input.id), cloneRecord(next))
    return cloneRecord(next)
  }

  async getById(params: { projectId: string; id: string }): Promise<WorkflowRunRecord | null> {
    const record = this.runs.get(storageKey(params.projectId, params.id))
    return record ? cloneRecord(record) : null
  }

  async getByExecutionIds(params: {
    readonly projectId: string
    readonly executionIds: readonly string[]
  }): Promise<readonly WorkflowRunRecord[]> {
    const byExecution = new Map(
      [...this.runs.values()]
        .filter((record) => record.projectId === params.projectId)
        .map((record) => [record.executionId, record])
    )

    return [...new Set(params.executionIds)].flatMap((executionId) => {
      const record = byExecution.get(executionId)
      return record ? [cloneRecord(record)] : []
    })
  }

  async list(input: ListWorkflowRunsInput): Promise<ListWorkflowRunsResult> {
    if (hasEmptyStatuses(input) || input.workflowIds?.length === 0) {
      return {
        runs: [],
        hasMore: false,
        total: 0,
      }
    }

    const order = input.order ?? "desc"
    const statuses = toStatusSet(input.statuses)
    const workflowIds = input.workflowIds ? new Set(input.workflowIds) : null
    const filtered = [...this.runs.values()]
      .filter((record) => record.projectId === input.projectId)
      .filter((record) => (input.workflowId ? record.workflowId === input.workflowId : true))
      .filter((record) => (workflowIds ? workflowIds.has(record.workflowId) : true))
      .filter((record) => !input.excludeWorkflowIds?.includes(record.workflowId))
      .filter((record) =>
        input.parentRunId === undefined ? true : (record.parentRunId ?? null) === input.parentRunId
      )
      .filter((record) =>
        input.parentNodeRunId === undefined
          ? true
          : record.parentNodeRunId === input.parentNodeRunId
      )
      .filter((record) =>
        matchesRunListDateFilters(record, {
          statuses,
          startedAfter: input.startedAfter,
          startedBefore: input.startedBefore,
        })
      )
      .sort((left, right) =>
        input.parentNodeRunId === undefined
          ? compareStartedAt(left, right, order)
          : ((left.itemIndex ?? 0) - (right.itemIndex ?? 0)) * (order === "asc" ? 1 : -1)
      )

    const { page, total, hasMore } = paginate(filtered, input)

    return {
      runs: page.map(cloneRecord),
      hasMore,
      total,
    }
  }

  async listLatestByWorkflowIds(
    input: ListLatestWorkflowRunsInput
  ): Promise<ListLatestWorkflowRunsResult> {
    const runs = latestStartedAtByOwnerId(
      [...this.runs.values()].filter((record) => record.projectId === input.projectId),
      input.workflowIds,
      (record) => record.workflowId
    )

    return {
      runs: runs.map(cloneRecord),
    }
  }

  private requireExistingWorkflowRun(projectId: string, id: string): WorkflowRunRecord {
    const record = this.runs.get(storageKey(projectId, id))
    if (!record) {
      throw new WorkflowRunError(
        `[Sixb] Workflow run '${id}' not found for project '${projectId}'.`
      )
    }

    return record
  }

  private requireRunningWorkflowRun(projectId: string, id: string): WorkflowRunRecord {
    const record = this.requireExistingWorkflowRun(projectId, id)
    if (record.status !== "running") {
      throw new WorkflowRunError(
        `[Sixb] Workflow run '${id}' for project '${projectId}' must be running.`
      )
    }

    return record
  }

  private requireFinishableWorkflowRun(input: FinishWorkflowRunInput): WorkflowRunRecord {
    const record = this.requireExistingWorkflowRun(input.projectId, input.id)
    if (record.status === "running") {
      return record
    }

    if (record.status === "waiting" && input.status !== "succeeded") {
      return record
    }

    if (record.status === "queued" && input.status !== "succeeded") {
      return record
    }

    throw new WorkflowRunError(
      `[Sixb] Workflow run '${input.id}' for project '${input.projectId}' cannot be finished from status '${record.status}'.`
    )
  }

  private assertExecutionOwnership(projectId: string, id: string, token?: string): void {
    this.assertRecordExecutionOwnership(this.requireExistingWorkflowRun(projectId, id), token)
  }

  private recordCurrentNode(projectId: string, id: string, nodeIndex: number): void {
    const record = this.requireExistingWorkflowRun(projectId, id)
    this.runs.set(storageKey(projectId, id), { ...record, currentNodeIndex: nodeIndex })
  }

  private assertRecordExecutionOwnership(record: WorkflowRunRecord, token?: string): void {
    if (!holdsRun(record, token)) throw this.staleExecution(record.id)
  }

  private staleExecution(id: string): WorkflowRunError {
    return new WorkflowRunError(
      `[Sixb] Execution token is no longer current on workflow run '${id}'.`
    )
  }
}

export class InMemoryWorkflowNodeRunStorage implements WorkflowNodeRunStorage {
  private readonly nodes = new Map<string, WorkflowNodeRunRecord>()

  constructor(
    private readonly workflowRuns: {
      requireRunningWorkflowRun(projectId: string, id: string): WorkflowRunRecord
      assertExecutionOwnership(projectId: string, id: string, token?: string): void
      recordCurrentNode(projectId: string, id: string, nodeIndex: number): void
    }
  ) {}

  snapshot(): InMemoryWorkflowNodeRunStorageSnapshot {
    return structuredClone(this.nodes)
  }

  restore(snapshot: InMemoryWorkflowNodeRunStorageSnapshot): void {
    this.nodes.clear()
    for (const [key, record] of structuredClone(snapshot)) {
      this.nodes.set(key, record)
    }
  }

  async start(input: StartWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    assertNonNegativeInteger(input.nodeIndex, "nodeIndex")

    const workflowRun = this.workflowRuns.requireRunningWorkflowRun(
      input.projectId,
      input.workflowRunId
    )
    this.workflowRuns.assertExecutionOwnership(
      input.projectId,
      input.workflowRunId,
      input.executionToken
    )
    if (workflowRun.workflowId !== input.workflowId) {
      throw new WorkflowRunError(
        `[Sixb] Workflow node run '${input.id}' workflow '${input.workflowId}' does not match workflow run '${input.workflowRunId}' workflow '${workflowRun.workflowId}'.`
      )
    }

    const key = storageKey(input.projectId, input.id)
    if (this.nodes.has(key)) {
      throw new WorkflowRunError(
        `[Sixb] Workflow node run '${input.id}' already exists for project '${input.projectId}'.`
      )
    }

    const startedAt = new Date(input.startedAt ?? new Date())
    const skipped = input.status === "skipped"
    const record: WorkflowNodeRunRecord = {
      id: input.id,
      projectId: input.projectId,
      workflowRunId: input.workflowRunId,
      workflowId: input.workflowId,
      nodeIndex: input.nodeIndex,
      nodeType: input.nodeType,
      nodeId: input.nodeId,
      nodeKey: input.nodeKey,
      status: skipped ? "skipped" : "running",
      input: cloneRecord(input.input),
      startedAt,
      ...(skipped ? { finishedAt: new Date(startedAt) } : {}),
      attempt: 1,
    }

    this.nodes.set(key, cloneRecord(record))
    this.workflowRuns.recordCurrentNode(input.projectId, input.workflowRunId, input.nodeIndex)
    return cloneRecord(record)
  }

  async retry(input: RetryWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    const existing = this.requireRunningNodeRun(input.projectId, input.id)
    this.workflowRuns.requireRunningWorkflowRun(input.projectId, existing.workflowRunId)
    this.workflowRuns.assertExecutionOwnership(
      input.projectId,
      existing.workflowRunId,
      input.executionToken
    )

    const next: WorkflowNodeRunRecord = {
      ...existing,
      attempt: existing.attempt + 1,
      error: normalizeFailure(input.error),
      ...earlierErrorsField(withEarlierError(existing.earlierErrors, existing.error)),
    }

    this.nodes.set(storageKey(input.projectId, input.id), cloneRecord(next))
    return cloneRecord(next)
  }

  async resume(input: ResumeWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    const existing = this.nodes.get(storageKey(input.projectId, input.id))
    if (existing?.status !== "waiting") {
      throw new WorkflowRunError(
        `[Sixb] Workflow node run '${input.id}' for project '${input.projectId}' must be waiting to resume.`
      )
    }
    this.workflowRuns.requireRunningWorkflowRun(input.projectId, existing.workflowRunId)
    this.workflowRuns.assertExecutionOwnership(
      input.projectId,
      existing.workflowRunId,
      input.executionToken
    )

    const next: WorkflowNodeRunRecord = { ...existing, status: "running" }

    this.nodes.set(storageKey(input.projectId, input.id), cloneRecord(next))
    return cloneRecord(next)
  }

  async restart(input: RestartWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    const existing = this.nodes.get(storageKey(input.projectId, input.id))
    const ended = existing?.status === "failed" || existing?.status === "cancelled"
    if (!existing || !ended || existing.restartRequestedAt === undefined) {
      throw new WorkflowRunError(
        `[Sixb] Workflow node run '${input.id}' for project '${input.projectId}' restarts only once a retry of its run asked for it.`
      )
    }
    this.workflowRuns.requireRunningWorkflowRun(input.projectId, existing.workflowRunId)
    this.workflowRuns.assertExecutionOwnership(
      input.projectId,
      existing.workflowRunId,
      input.executionToken
    )

    const attempt = existing.attempt + 1
    const {
      finishedAt: _finishedAt,
      output: _output,
      restartRequestedAt: _requested,
      ...kept
    } = existing
    const next: WorkflowNodeRunRecord = {
      ...kept,
      status: "running",
      input: cloneRecord(input.input),
      startedAt: new Date(input.startedAt ?? new Date()),
      attempt,
      restartAttempt: attempt,
    }

    this.nodes.set(storageKey(input.projectId, input.id), cloneRecord(next))
    return cloneRecord(next)
  }

  async finish(input: FinishWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord> {
    const existing = this.requireActiveNodeRun(input.projectId, input.id)
    this.workflowRuns.assertExecutionOwnership(
      input.projectId,
      existing.workflowRunId,
      input.executionToken
    )
    const base: WorkflowNodeRunRecord = {
      ...existing,
      status: input.status,
      finishedAt: new Date(input.finishedAt ?? new Date()),
      ...earlierErrorsField(withEarlierError(existing.earlierErrors, existing.error)),
    }

    const next: WorkflowNodeRunRecord =
      input.status === "succeeded"
        ? {
            ...base,
            output: input.output ? cloneRecord(input.output) : undefined,
            error: undefined,
          }
        : {
            ...base,
            output: undefined,
            error: normalizeFailure(input.error),
          }

    this.nodes.set(storageKey(input.projectId, input.id), cloneRecord(next))
    return cloneRecord(next)
  }

  /** The retry's mark on the node it restarts at, when that node started. */
  requestRestart(projectId: string, workflowRunId: string, nodeIndex: number, at: Date): void {
    const node = [...this.nodes.values()].find(
      (candidate) =>
        candidate.projectId === projectId &&
        candidate.workflowRunId === workflowRunId &&
        candidate.nodeIndex === nodeIndex &&
        (candidate.status === "failed" || candidate.status === "cancelled")
    )
    if (!node) return

    this.nodes.set(
      storageKey(projectId, node.id),
      cloneRecord({ ...node, restartRequestedAt: new Date(at) })
    )
  }

  activeIds(projectId: string, workflowRunId: string): string[] {
    return [...this.nodes.values()]
      .filter((node) => node.projectId === projectId && node.workflowRunId === workflowRunId)
      .filter((node) => node.status === "running" || node.status === "waiting")
      .map((node) => node.id)
  }

  /** The node half of a run's cancel: every running or waiting node of the run, in node order. */
  cancelActive(input: {
    readonly projectId: string
    readonly workflowRunId: string
    readonly cancelledAt: Date
    readonly error?: SixbFailure<WorkflowRunFailureCode>
  }): WorkflowNodeRunRecord[] {
    const active = [...this.nodes.values()]
      .filter((node) => node.projectId === input.projectId)
      .filter((node) => node.workflowRunId === input.workflowRunId)
      .filter((node) => node.status === "running" || node.status === "waiting")
      .sort((left, right) => left.nodeIndex - right.nodeIndex)

    return active.map((node) => {
      const cancelled: WorkflowNodeRunRecord = {
        ...node,
        status: "cancelled",
        finishedAt: new Date(input.cancelledAt),
        output: undefined,
        error: input.error,
        ...earlierErrorsField(withEarlierError(node.earlierErrors, node.error)),
      }

      this.nodes.set(storageKey(node.projectId, node.id), cloneRecord(cancelled))
      return cloneRecord(cancelled)
    })
  }

  /** The node half of a run's park: the run checked the fence and is parking with it. */
  park(input: {
    readonly projectId: string
    readonly id: string
    readonly workflowRunId: string
  }): WorkflowNodeRunRecord {
    const existing = this.requireRunningNodeRun(input.projectId, input.id)
    if (existing.workflowRunId !== input.workflowRunId) {
      throw new WorkflowRunError(
        `[Sixb] Workflow node run '${input.id}' does not belong to workflow run '${input.workflowRunId}'.`
      )
    }

    // The error stays: a node that waits to try again shows why.
    const next: WorkflowNodeRunRecord = {
      ...existing,
      status: "waiting",
      finishedAt: undefined,
      output: undefined,
    }

    this.nodes.set(storageKey(input.projectId, input.id), cloneRecord(next))
    return cloneRecord(next)
  }

  async getById(params: { projectId: string; id: string }): Promise<WorkflowNodeRunRecord | null> {
    const record = this.nodes.get(storageKey(params.projectId, params.id))
    return record ? cloneRecord(record) : null
  }

  async list(input: ListWorkflowNodeRunsInput): Promise<ListWorkflowNodeRunsResult> {
    if (hasEmptyStatuses(input)) {
      return {
        nodes: [],
        hasMore: false,
        total: 0,
      }
    }

    const order = input.order ?? "desc"
    const statuses = toStatusSet(input.statuses)
    const filtered = [...this.nodes.values()]
      .filter((record) => record.projectId === input.projectId)
      .filter((record) =>
        input.workflowRunId ? record.workflowRunId === input.workflowRunId : true
      )
      .filter((record) => (input.workflowId ? record.workflowId === input.workflowId : true))
      .filter((record) => (input.nodeType ? record.nodeType === input.nodeType : true))
      .filter((record) => (input.nodeId ? record.nodeId === input.nodeId : true))
      .filter((record) => (input.nodeKey ? record.nodeKey === input.nodeKey : true))
      .filter((record) =>
        matchesRunListDateFilters(record, {
          statuses,
          startedAfter: input.startedAfter,
          startedBefore: input.startedBefore,
        })
      )
      .sort((left, right) =>
        input.workflowRunId
          ? (left.nodeIndex - right.nodeIndex) * (order === "asc" ? 1 : -1)
          : compareStartedAt(left, right, order)
      )

    const { page, total, hasMore } = paginate(filtered, input)

    return {
      nodes: page.map(cloneRecord),
      hasMore,
      total,
    }
  }

  private requireRunningNodeRun(projectId: string, id: string): WorkflowNodeRunRecord {
    const record = this.nodes.get(storageKey(projectId, id))
    if (!record) {
      throw new WorkflowRunError(
        `[Sixb] Workflow node run '${id}' not found for project '${projectId}'.`
      )
    }

    if (record.status !== "running") {
      throw new WorkflowRunError(
        `[Sixb] Workflow node run '${id}' for project '${projectId}' must be running.`
      )
    }

    return record
  }

  private requireActiveNodeRun(projectId: string, id: string): WorkflowNodeRunRecord {
    const record = this.nodes.get(storageKey(projectId, id))
    if (!record) {
      throw new WorkflowRunError(
        `[Sixb] Workflow node run '${id}' not found for project '${projectId}'.`
      )
    }

    if (record.status !== "running" && record.status !== "waiting") {
      throw new WorkflowRunError(
        `[Sixb] Workflow node run '${id}' for project '${projectId}' is already terminal.`
      )
    }

    return record
  }

  requireAgentNodeRun(projectId: string, id: string): WorkflowNodeRunRecord {
    const node = this.nodes.get(storageKey(projectId, id))
    if (!node) {
      throw new WorkflowRunError(
        `[Sixb] Workflow node run '${id}' not found for project '${projectId}'.`
      )
    }
    if (node.nodeType !== "agent") {
      throw new WorkflowRunError(`[Sixb] Workflow node run '${id}' is not an agent node.`)
    }
    return node
  }
}

export class InMemoryWorkflowAgentNodeRunStorage implements WorkflowAgentNodeRunStorage {
  private readonly runs = new Map<string, WorkflowAgentNodeRunRecord>()

  constructor(
    private readonly nodes: {
      requireAgentNodeRun(projectId: string, id: string): WorkflowNodeRunRecord
      requireWorkflowRun(projectId: string, id: string): WorkflowRunRecord
    },
    private readonly executions: ExecutionStorage
  ) {}

  snapshot(): InMemoryWorkflowAgentNodeRunStorageSnapshot {
    return structuredClone(this.runs)
  }

  restore(snapshot: InMemoryWorkflowAgentNodeRunStorageSnapshot): void {
    this.runs.clear()
    for (const [key, record] of structuredClone(snapshot)) this.runs.set(key, record)
  }

  async create(input: CreateWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord> {
    const node = this.nodes.requireAgentNodeRun(input.projectId, input.nodeRunId)
    const workflowRun = this.nodes.requireWorkflowRun(input.projectId, node.workflowRunId)
    await assertWorkflowAgentNodeRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      nodeRunId: input.nodeRunId,
      actorId: input.actorId,
      workflowExecutionId: workflowRun.executionId,
    })
    // Queued in the park that moves its node to waiting.
    if (node.status !== "running" && node.status !== "waiting") {
      throw new WorkflowRunError(
        `[Sixb] Agent workflow node run '${input.nodeRunId}' must be running or waiting when queued.`
      )
    }
    const key = storageKey(input.projectId, input.nodeRunId)
    if (this.runs.has(key)) {
      throw new WorkflowRunError(
        `[Sixb] Agent execution already exists for workflow node run '${input.nodeRunId}'.`
      )
    }
    if (
      [...this.runs.values()].some(
        (run) => run.projectId === input.projectId && run.executionId === input.executionId
      )
    ) {
      throw new WorkflowRunError(
        `[Sixb] Execution '${input.executionId}' already belongs to another Workflow Agent-node run.`
      )
    }
    const record: WorkflowAgentNodeRunRecord = {
      projectId: input.projectId,
      nodeRunId: input.nodeRunId,
      executionId: input.executionId,
      actorId: input.actorId,
      status: "queued",
      prompt: input.prompt,
      attempt: 0,
      createdAt: new Date(input.createdAt ?? new Date()),
    }
    this.runs.set(key, cloneRecord(record))
    return cloneRecord(record)
  }

  async claimNext(input: ClaimNextRunInput): Promise<TakenRun<WorkflowAgentNodeRunRecord> | null> {
    const now = new Date()
    const [ready] = [...this.runs.values()]
      .filter(
        (run) =>
          run.projectId === input.projectId &&
          isClaimableBy(run, input) &&
          isReadyAgentNode(run, now)
      )
      .sort(
        (left, right) =>
          left.createdAt.getTime() - right.createdAt.getTime() ||
          left.nodeRunId.localeCompare(right.nodeRunId)
      )
    if (!ready) return null

    const outcome = ready.status === "queued" ? "started" : "resumed"
    const taken = this.save({
      ...ready,
      status: "running",
      attempt: ready.attempt + 1,
      execution: newRunExecution(now),
      availableAt: undefined,
      startedAt: ready.startedAt ?? now,
    })
    return { outcome, run: taken }
  }

  async countReady(input: CountReadyInput): Promise<readonly ReadyCount[]> {
    const now = new Date()
    const ready = [...this.runs.values()].filter(
      (run) => run.projectId === input.projectId && isReadyAgentNode(run, now)
    )
    return tallyReady(
      ready.map((run) => ({
        group: run.nodeRunId,
        readySince: readySince({ ...run, queuedAt: run.createdAt }),
        retry: run.attempt > 0,
      })),
      input,
      now
    )
  }

  async renew(input: RenewWorkflowAgentNodeRunInput): Promise<boolean> {
    const run = this.heldRun(input)
    const renewed = run && renewedRun(run)
    if (!renewed) return false

    this.save(renewed)
    return true
  }

  async handBack(input: HandBackWorkflowAgentNodeRunInput): Promise<boolean> {
    const run = this.heldRun(input)
    if (!run) return false

    this.save(handedBackRun(run, input))
    return true
  }

  private heldRun(input: RenewWorkflowAgentNodeRunInput): WorkflowAgentNodeRunRecord | undefined {
    const run = this.runs.get(storageKey(input.projectId, input.nodeRunId))
    return run?.status === "running" && run.execution?.token === input.executionToken
      ? run
      : undefined
  }

  async finish(input: FinishWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord> {
    const run = this.requireOwned(input.projectId, input.nodeRunId, input.executionToken)
    return this.save({
      ...run,
      status: input.status,
      ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
      ...(input.finishReason === undefined ? {} : { finishReason: input.finishReason }),
      ...(input.trace === undefined ? {} : { trace: cloneRecord(input.trace) }),
      ...(input.diagnostics === undefined ? {} : { diagnostics: cloneRecord(input.diagnostics) }),
      ...(input.status === "succeeded" || input.error === undefined
        ? {}
        : { error: normalizeAgentFailure(input.error) }),
      execution: undefined,
      availableAt: undefined,
      completedAt: new Date(input.completedAt ?? new Date()),
    })
  }

  async cancel(input: CancelWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord> {
    const run = this.requireExisting(input.projectId, input.nodeRunId)
    // One that ended meanwhile, by its own finish or another cancel, stays as it ended.
    if (run.status !== "queued" && run.status !== "running") return cloneRecord(run)
    return this.save({
      ...run,
      status: "cancelled",
      execution: undefined,
      availableAt: undefined,
      error: normalizeAgentFailure(input.error),
      completedAt: new Date(input.completedAt ?? new Date()),
    })
  }

  async getByNodeRunId(params: {
    projectId: string
    nodeRunId: string
  }): Promise<WorkflowAgentNodeRunRecord | null> {
    const run = this.runs.get(storageKey(params.projectId, params.nodeRunId))
    return run ? cloneRecord(run) : null
  }

  async list(input: ListWorkflowAgentNodeRunsInput): Promise<ListWorkflowAgentNodeRunsResult> {
    const statuses = input.statuses ? new Set(input.statuses) : null
    const order = input.order ?? "desc"
    const filtered = [...this.runs.values()]
      .filter((run) => run.projectId === input.projectId)
      .filter((run) => (input.actorId ? run.actorId === input.actorId : true))
      .filter((run) => (statuses ? statuses.has(run.status) : true))
      .sort((a, b) =>
        order === "asc"
          ? a.createdAt.getTime() - b.createdAt.getTime()
          : b.createdAt.getTime() - a.createdAt.getTime()
      )
    const { page, total, hasMore } = paginate(filtered, input)
    return { runs: page.map(cloneRecord), total, hasMore }
  }

  private requireStatus(
    projectId: string,
    nodeRunId: string,
    status: WorkflowAgentNodeRunRecord["status"]
  ): WorkflowAgentNodeRunRecord {
    const run = this.runs.get(storageKey(projectId, nodeRunId))
    if (!run) throw new WorkflowRunError(`[Sixb] Agent workflow node run '${nodeRunId}' not found.`)
    if (run.status !== status) {
      throw new WorkflowRunError(
        `[Sixb] Agent workflow node run '${nodeRunId}' must be ${status} (status '${run.status}').`
      )
    }
    return run
  }

  private requireExisting(projectId: string, nodeRunId: string): WorkflowAgentNodeRunRecord {
    const run = this.runs.get(storageKey(projectId, nodeRunId))
    if (!run) {
      throw new WorkflowRunError(
        `[Sixb] Agent workflow node run '${nodeRunId}' not found for project '${projectId}'.`
      )
    }
    return run
  }

  private requireOwned(
    projectId: string,
    nodeRunId: string,
    token: string
  ): WorkflowAgentNodeRunRecord {
    const run = this.requireStatus(projectId, nodeRunId, "running")
    if (run.execution?.token !== token) {
      throw new WorkflowRunError(
        `[Sixb] Execution token is no longer current on agent workflow node run '${nodeRunId}'.`
      )
    }
    return run
  }

  private save(record: WorkflowAgentNodeRunRecord): WorkflowAgentNodeRunRecord {
    this.runs.set(storageKey(record.projectId, record.nodeRunId), cloneRecord(record))
    return cloneRecord(record)
  }
}

interface KeptWake {
  readonly nodeRunId: string
  readonly wakeAt: Date
}

class InMemoryWorkflowDefinitionStorage implements WorkflowDefinitionStorage {
  private readonly definitions = new Map<string, WorkflowDefinitionRecord>()

  snapshot(): InMemoryWorkflowDefinitionStorageSnapshot {
    return structuredClone(this.definitions)
  }

  restore(snapshot: InMemoryWorkflowDefinitionStorageSnapshot): void {
    this.definitions.clear()
    for (const [key, record] of structuredClone(snapshot)) {
      this.definitions.set(key, record)
    }
  }

  async register(input: RegisterWorkflowDefinitionsInput): Promise<void> {
    const registeredAt = new Date(input.registeredAt ?? new Date())

    for (const definition of input.definitions) {
      const key = storageKey(input.projectId, definition.hash)
      const known = this.definitions.get(key)

      if (known) {
        if (registeredAt > known.lastRegisteredAt) {
          this.definitions.set(key, { ...known, lastRegisteredAt: registeredAt })
        }
        continue
      }

      this.definitions.set(key, {
        projectId: input.projectId,
        hash: definition.hash,
        workflowId: definition.workflowId,
        shape: structuredClone(definition.shape),
        registeredAt,
        lastRegisteredAt: registeredAt,
      })
    }
  }

  async get(params: {
    readonly projectId: string
    readonly hash: string
  }): Promise<WorkflowDefinitionRecord | null> {
    const record = this.definitions.get(storageKey(params.projectId, params.hash))
    return record ? structuredClone(record) : null
  }
}

type InMemoryWorkflowDefinitionStorageSnapshot = Map<string, WorkflowDefinitionRecord>

class InMemoryWorkflowRunJoinStorage implements WorkflowRunJoinStorage {
  private readonly joins = new Map<string, WorkflowRunJoinRecord>()

  snapshot(): InMemoryWorkflowRunJoinStorageSnapshot {
    return structuredClone(this.joins)
  }

  restore(snapshot: InMemoryWorkflowRunJoinStorageSnapshot): void {
    this.joins.clear()
    for (const [key, record] of structuredClone(snapshot)) this.joins.set(key, record)
  }

  async record(input: RecordWorkflowRunJoinInput): Promise<WorkflowRunJoinRecord> {
    const key = storageKey(input.projectId, input.runId)
    if (this.joins.has(key)) {
      throw new WorkflowRunError(
        `[Sixb] Workflow run '${input.runId}' already joined another run in project '${input.projectId}'.`
      )
    }

    const record: WorkflowRunJoinRecord = {
      ...structuredClone(input),
      joinedAt: new Date(input.joinedAt ?? new Date()),
    }
    this.joins.set(key, record)
    return structuredClone(record)
  }

  async get(params: {
    readonly projectId: string
    readonly runId: string
  }): Promise<WorkflowRunJoinRecord | null> {
    const record = this.joins.get(storageKey(params.projectId, params.runId))
    return record ? structuredClone(record) : null
  }
}

type InMemoryWorkflowRunJoinStorageSnapshot = Map<string, WorkflowRunJoinRecord>

/** A queued node, or a running one whose lease ended, unless a hand-back holds it back. */
function isReadyAgentNode(run: WorkflowAgentNodeRunRecord, now: Date): boolean {
  if (run.availableAt && run.availableAt.getTime() > now.getTime()) return false
  return (
    run.status === "queued" ||
    (run.status === "running" &&
      run.execution !== undefined &&
      run.execution.leaseExpiresAt.getTime() <= now.getTime())
  )
}

export interface InMemoryWorkflowRunStorageSnapshot {
  readonly runs: Map<string, WorkflowRunRecord>
  readonly keptWakes: Map<string, KeptWake>
  readonly nodes: InMemoryWorkflowNodeRunStorageSnapshot
  readonly agentNodes: InMemoryWorkflowAgentNodeRunStorageSnapshot
  readonly definitions: InMemoryWorkflowDefinitionStorageSnapshot
  readonly joins: InMemoryWorkflowRunJoinStorageSnapshot
}

export type InMemoryWorkflowNodeRunStorageSnapshot = Map<string, WorkflowNodeRunRecord>
export type InMemoryWorkflowAgentNodeRunStorageSnapshot = Map<string, WorkflowAgentNodeRunRecord>

function earlierErrorsField(
  earlierErrors: WorkflowNodeRunRecord["earlierErrors"]
): Pick<WorkflowNodeRunRecord, "earlierErrors"> {
  return earlierErrors ? { earlierErrors } : {}
}
