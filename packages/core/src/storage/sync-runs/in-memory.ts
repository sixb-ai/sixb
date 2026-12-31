import { parseSixbFailure } from "../../errors/internal"
import type { SixbFailure } from "../../errors/types"
import { cloneJsonValue, type JsonValue } from "../../json"
import type { ExecutionStorage } from "../executions"
import {
  cancelLostRun,
  type CancelLostRunInput,
  type CancelRunInput,
  type CancelRunResult,
  type ClaimNextRunInput,
  type HandBackRunInput,
  handedBackRun,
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
  compareStartedAt,
  hasEmptyStatuses,
  latestStartedAtByOwnerId,
  matchesRunListDateFilters,
  paginate,
  type RunSpan,
  runSpanTimes,
  toStatusSet,
} from "../run-listing"
import { SyncRunError } from "./errors"
import { assertSyncRunExecution } from "./provider"
import { canFinishSyncRun } from "./transitions"
import type {
  FinishSyncRunInput,
  ListLatestSyncConnectionRunsInput,
  ListLatestSyncRunsInput,
  ListLatestSyncRunsResult,
  ListSyncRunsInput,
  ListSyncRunSpansInput,
  ListSyncRunsResult,
  OldestQueuedSyncRunInput,
  PrepareSyncRunCommitInput,
  QueueSyncRunInput,
  SyncRunFailureCode,
  SyncRunRecord,
  SyncRunStorage,
} from "./types"
import { SYNC_RUN_FAILURE_CODES } from "./types"

function syncRunKey(projectId: string, id: string): string {
  return `${projectId}:${id}`
}

function cloneSyncRunRecord(record: SyncRunRecord): SyncRunRecord {
  return structuredClone(record)
}

function normalizeCheckpoint(checkpoint: JsonValue | undefined): JsonValue | undefined {
  return checkpoint !== undefined ? cloneJsonValue(checkpoint) : undefined
}

function normalizeError(
  error: SixbFailure<SyncRunFailureCode> | undefined
): SixbFailure<SyncRunFailureCode> | undefined {
  return error ? parseSixbFailure(error, SYNC_RUN_FAILURE_CODES) : undefined
}

export class InMemorySyncRunStorage implements SyncRunStorage {
  private readonly rows = new Map<string, SyncRunRecord>()
  readonly joins = new InMemoryRunJoins("Sync", SyncRunError)

  constructor(private readonly executions: ExecutionStorage) {}

  snapshot(): InMemorySyncRunStorageSnapshot {
    return { runs: structuredClone(this.rows), joins: this.joins.snapshot() }
  }

  restore(snapshot: InMemorySyncRunStorageSnapshot): void {
    this.rows.clear()
    for (const [key, record] of structuredClone(snapshot.runs)) {
      this.rows.set(key, record)
    }

    this.joins.restore(snapshot.joins)
  }

  async queue(input: QueueSyncRunInput): Promise<SyncRunRecord> {
    const key = syncRunKey(input.projectId, input.id)
    const existing = this.rows.get(key)
    if (existing) {
      throw new SyncRunError(
        `[Sixb] Sync run '${input.id}' already exists for project '${input.projectId}'.`
      )
    }
    if (
      [...this.rows.values()].some(
        (run) => run.projectId === input.projectId && run.executionId === input.executionId
      )
    ) {
      throw new SyncRunError(
        `[Sixb] Execution '${input.executionId}' already belongs to another Sync run.`
      )
    }
    await assertSyncRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
      syncId: input.syncId,
    })

    const queuedAt = new Date(input.queuedAt ?? new Date())
    const record: SyncRunRecord = {
      id: input.id,
      projectId: input.projectId,
      executionId: input.executionId,
      syncId: input.syncId,
      ...(input.connectionId === undefined ? {} : { connectionId: input.connectionId }),
      datasetId: input.datasetId,
      mode: input.mode,
      status: "queued",
      attempt: 0,
      queuedAt,
      expectedLatestVersionId: input.expectedLatestVersionId,
      commitMessage: input.commitMessage,
    }

    this.rows.set(key, structuredClone(record))
    return cloneSyncRunRecord(record)
  }

  async claimNext(input: ClaimNextRunInput): Promise<TakenRun<SyncRunRecord> | null> {
    const now = new Date()

    for (const candidate of selectClaimCandidates(this.rows.values(), input.projectId, now)) {
      const plan = planRunClaim(
        cloneSyncRunRecord(candidate),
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

    this.write(renewed)
    return true
  }

  async handBack(input: HandBackRunInput): Promise<boolean> {
    const existing = this.heldRun(input)
    if (!existing) return false

    this.write(handedBackRun(existing, input))
    return true
  }

  async listLost(input: ListLostRunsInput): Promise<readonly SyncRunRecord[]> {
    return selectLostRuns(this.rows.values(), input).map((run) => structuredClone(run))
  }

  async cancelLost(input: CancelLostRunInput): Promise<SyncRunRecord | null> {
    const { projectId, id, error } = input
    return cancelLostRun(this.rows.get(syncRunKey(projectId, id)), input.lost, () =>
      this.finish({ projectId, id, status: "cancelled", error })
    )
  }

  async cancel(input: CancelRunInput): Promise<CancelRunResult<SyncRunRecord>> {
    const { projectId, id, error, cancelledAt } = input
    const run = this.requireRun(projectId, id)
    const outcome = planRunCancel(run.status, run.commitPreparedAt !== undefined)
    if (outcome !== "cancelled") return { outcome, run: cloneSyncRunRecord(run) }

    const ended = await this.finish({
      projectId,
      id,
      status: "cancelled",
      error,
      finishedAt: cancelledAt,
    })
    return { outcome, run: ended }
  }

  private heldRun(input: RenewRunInput): SyncRunRecord | undefined {
    const existing = this.rows.get(syncRunKey(input.projectId, input.id))
    return existing?.status === "running" && existing.execution?.token === input.executionToken
      ? existing
      : undefined
  }

  async prepareCommit(input: PrepareSyncRunCommitInput): Promise<SyncRunRecord> {
    const existing = this.requireHeldRun(input.projectId, input.id, input.executionToken)

    return this.write({
      ...existing,
      rowsRead: input.rowsRead,
      checkpoint: normalizeCheckpoint(input.checkpoint),
      commitPreparedAt: new Date(input.preparedAt ?? new Date()),
    })
  }

  async finish(input: FinishSyncRunInput): Promise<SyncRunRecord> {
    const existing = this.requireRun(input.projectId, input.id)

    if (!canFinishSyncRun(existing.status, input)) {
      throw new SyncRunError(
        `[Sixb] Sync run '${input.id}' cannot finish from status '${existing.status}'.`
      )
    }

    if (!mayFinishRun(existing, input)) throw staleExecution(input.id)

    if (input.status === "succeeded") {
      if (input.output && input.output.datasetId !== existing.datasetId) {
        throw new SyncRunError(
          `[Sixb] Sync run '${input.id}' output dataset '${input.output.datasetId}' does not match '${existing.datasetId}'.`
        )
      }
      if (!input.output && input.rowsRead !== 0 && existing.mode !== "merge") {
        throw new SyncRunError(
          `[Sixb] Sync run '${input.id}' may omit its output with rows read only for an initial merge no-op.`
        )
      }
    }

    const base: SyncRunRecord = {
      ...existing,
      status: input.status,
      execution: undefined,
      finishedAt: new Date(input.finishedAt ?? new Date()),
    }

    const next: SyncRunRecord =
      input.status === "succeeded"
        ? {
            ...base,
            rowsRead: input.rowsRead,
            output: input.output ? structuredClone(input.output) : undefined,
            error: undefined,
            checkpoint: normalizeCheckpoint(input.checkpoint),
          }
        : {
            ...base,
            rowsRead: input.rowsRead ?? existing.rowsRead,
            output: undefined,
            error: normalizeError(input.error),
            checkpoint: undefined,
          }

    return this.write(next)
  }

  async getById(params: { projectId: string; id: string }): Promise<SyncRunRecord | null> {
    const record = this.rows.get(syncRunKey(params.projectId, params.id))
    return record ? cloneSyncRunRecord(record) : null
  }

  async list(input: ListSyncRunsInput): Promise<ListSyncRunsResult> {
    const { page, total, hasMore } = paginate(this.matching(input), input)

    return { runs: page.map(cloneSyncRunRecord), hasMore, total }
  }

  async listSpans(input: ListSyncRunSpansInput): Promise<readonly RunSpan[]> {
    return this.matching(input)
      .slice(0, input.limit)
      .map((run) => ({
        id: run.id,
        definitionId: run.syncId,
        ...(run.connectionId === undefined ? {} : { connectionId: run.connectionId }),
        ...runSpanTimes(run),
      }))
  }

  /** The runs `input` matches, in its order and before its page. */
  private matching(input: ListSyncRunsInput): readonly SyncRunRecord[] {
    if (hasEmptyStatuses(input) || input.syncIds?.length === 0) {
      return []
    }

    const order = input.order ?? "desc"
    const statuses = toStatusSet(input.statuses)
    const syncIds = input.syncIds ? new Set(input.syncIds) : null

    return [...this.rows.values()]
      .filter((record) => record.projectId === input.projectId)
      .filter((record) => (input.syncId ? record.syncId === input.syncId : true))
      .filter((record) => (syncIds ? syncIds.has(record.syncId) : true))
      .filter((record) =>
        input.connectionId === undefined
          ? true
          : (record.connectionId ?? null) === input.connectionId
      )
      .filter((record) => isVisibleRun(record, input.visibleConnectionIds))
      .filter((record) => (input.datasetId ? record.datasetId === input.datasetId : true))
      .filter((record) =>
        matchesRunListDateFilters(record, {
          statuses,
          startedAfter: input.startedAfter,
          startedBefore: input.startedBefore,
        })
      )
      .sort((left, right) => compareStartedAt(left, right, order))
  }

  async listLatestBySyncIds(input: ListLatestSyncRunsInput): Promise<ListLatestSyncRunsResult> {
    const runs = latestStartedAtByOwnerId(
      [...this.rows.values()].filter(
        (record) =>
          record.projectId === input.projectId && isVisibleRun(record, input.visibleConnectionIds)
      ),
      input.syncIds,
      (record) => record.syncId
    )

    return {
      runs: runs.map(cloneSyncRunRecord),
    }
  }

  async listLatestByConnection(
    input: ListLatestSyncConnectionRunsInput
  ): Promise<ListLatestSyncRunsResult> {
    const syncIds = new Set(input.syncIds)
    const connectionIds = input.connectionIds ? new Set(input.connectionIds) : null
    const latest = new Map<string, SyncRunRecord>()
    for (const record of this.rows.values()) {
      const { connectionId } = record
      if (record.projectId !== input.projectId || connectionId === undefined) continue
      if (!syncIds.has(record.syncId) || (connectionIds && !connectionIds.has(connectionId))) {
        continue
      }
      const key = JSON.stringify([record.syncId, connectionId])
      const current = latest.get(key)
      if (!current || compareStartedAt(record, current, "desc") < 0) latest.set(key, record)
    }
    return { runs: [...latest.values()].map(cloneSyncRunRecord) }
  }

  async oldestQueued(input: OldestQueuedSyncRunInput): Promise<SyncRunRecord | null> {
    const [oldest] = [...this.rows.values()]
      .filter(
        (record) =>
          record.projectId === input.projectId &&
          record.syncId === input.syncId &&
          record.connectionId === input.connectionId &&
          record.status === "queued" &&
          record.queuedAt.getTime() > input.queuedAfter.getTime()
      )
      .sort(compareQueuedAt)

    return oldest ? cloneSyncRunRecord(oldest) : null
  }

  // One transaction runs at a time here: nothing else can be admitted meanwhile.
  async lockRunId(_params: { projectId: string; id: string }): Promise<void> {}

  async getRequested(params: {
    projectId: string
    id: string
  }): Promise<RequestedRun<SyncRunRecord>> {
    return {
      run: await this.getById(params),
      join: await this.joins.get({ projectId: params.projectId, runId: params.id }),
    }
  }

  private requireRun(projectId: string, id: string): SyncRunRecord {
    const existing = this.rows.get(syncRunKey(projectId, id))
    if (!existing) {
      throw new SyncRunError(`[Sixb] Sync run '${id}' not found for project '${projectId}'.`)
    }
    return existing
  }

  private requireHeldRun(projectId: string, id: string, token: string): SyncRunRecord {
    const existing = this.requireRun(projectId, id)
    if (existing.status !== "running" || existing.execution?.token !== token) {
      throw staleExecution(id)
    }
    return existing
  }

  /**
   * The running run of the same Sync that `run` must not overlap. One with no lease was started by
   * an older version, which never promised the rule, so it is left out.
   */
  private runningSibling(run: SyncRunRecord): SyncRunRecord | undefined {
    return [...this.rows.values()].find(
      (other) =>
        other.projectId === run.projectId &&
        other.syncId === run.syncId &&
        other.id !== run.id &&
        other.status === "running" &&
        other.execution !== undefined
    )
  }

  private take(run: SyncRunRecord, plan: TakeRunPlan): TakenRun<SyncRunRecord> {
    const { outcome, startedAt, attempt, execution } = plan

    return {
      outcome,
      run: this.write({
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

  private write(run: SyncRunRecord): SyncRunRecord {
    this.rows.set(syncRunKey(run.projectId, run.id), structuredClone(run))
    return cloneSyncRunRecord(run)
  }
}

/** Whether `visibleConnectionIds` keeps this run, as `ListSyncRunsInput` describes. */
function isVisibleRun(
  record: SyncRunRecord,
  visibleConnectionIds: readonly string[] | undefined
): boolean {
  return (
    visibleConnectionIds === undefined ||
    record.connectionId === undefined ||
    visibleConnectionIds.includes(record.connectionId)
  )
}

function staleExecution(id: string): SyncRunError {
  return new SyncRunError(`[Sixb] Execution token is no longer current on sync run '${id}'.`)
}

function compareQueuedAt(left: SyncRunRecord, right: SyncRunRecord): number {
  const byTime = left.queuedAt.getTime() - right.queuedAt.getTime()
  if (byTime !== 0) return byTime

  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

export interface InMemorySyncRunStorageSnapshot {
  readonly runs: Map<string, SyncRunRecord>
  readonly joins: Map<string, RunJoinRecord>
}
