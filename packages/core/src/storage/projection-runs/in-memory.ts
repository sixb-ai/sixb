import type { ExecutionStorage } from "../executions"
import {
  type CancelRunInput,
  type CancelRunResult,
  type ClaimableRun,
  type ClaimNextRunInput,
  type HandBackRunInput,
  newRunExecution,
  planRunCancel,
  planRunClaim,
  type RenewRunInput,
  RUN_LEASE_MS,
  selectClaimCandidates,
  type TakenRun,
} from "../run-claim"
import {
  compareStartedAt,
  latestStartedAtByOwnerId,
  matchesRunListDateFilters,
  paginate,
  type RunSpan,
  runSpanTimes,
} from "../run-listing"
import { ProjectionRunError } from "./errors"
import {
  advanceProjectionTelemetry,
  assertGenericProgressDoesNotAdvanceTelemetry,
  assertProjectionMissingTarget,
  assertProjectionRunAttempt,
  assertProjectionRunDurableExecution,
  assertProjectionRunListWindow,
  assertProjectionRunNonEmpty,
  assertProjectionRunQueueInput,
  assertProjectionRunRunning,
  claimableProjectionRun,
  claimedProjectionRun,
  createProjectionRunRecord,
  finishProjectionRunRecord,
  immutableDatasetVersionConflict,
  INTERRUPTED_RUN_WAIT_MS,
  mergeProjectionRunProgress,
  parseProjectionAttemptFailure,
  planProjectionRunCancel,
  projectionRunNotFound,
  projectionRunProgressed,
  projectionRunSupersedes,
  publicProjectionRunRecord,
  replacementProjectionOf,
  requireTelemetryProjectionRun,
  selectTelemetryWriters,
  staleProjectionRunExecution,
  type StoredProjectionRunRecord,
} from "./provider"
import {
  type AdvanceProjectionTelemetryCheckpointInput,
  type ClaimedProjectionRun,
  type FindSupersedingProjectionRunInput,
  type FinishProjectionRunInput,
  type ListLatestProjectionRunsInput,
  type ListLatestProjectionRunsResult,
  type ListProjectionRunsInput,
  type ListProjectionRunSpansInput,
  type ListProjectionRunsResult,
  type ListTelemetryWritersInput,
  type LockProjectionRunForMaterializationInput,
  type LockProjectionRunForMaterializationOptions,
  projectionRunObjectTypesVisible,
  type ProjectionRunRecord,
  type ProjectionRunStorage,
  type QueueProjectionRunInput,
  type RecordProjectionAttemptFailureInput,
  type RecordProjectionMissingTargetInput,
  type TelemetryProjectionRunRecord,
  type UpdateProjectionRunInput,
} from "./types"

type RunRootOperation = <T>(run: () => Promise<T> | T) => Promise<T>
const runDirectly: RunRootOperation = async <T>(run: () => Promise<T> | T): Promise<T> => run()

function projectionRunKey(projectId: string, id: string): string {
  return JSON.stringify([projectId, id])
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function compareRuns(a: ProjectionRunRecord, b: ProjectionRunRecord, order: "asc" | "desc") {
  return compareStartedAt(a, b, order)
}

export class InMemoryProjectionRunStorage implements ProjectionRunStorage {
  private readonly rows = new Map<string, StoredProjectionRunRecord>()
  private readonly runRootOperation: RunRootOperation

  constructor(input: {
    readonly executions: ExecutionStorage
    readonly runRootOperation?: RunRootOperation
  }) {
    this.executions = input.executions
    this.runRootOperation = input.runRootOperation ?? runDirectly
  }

  private readonly executions: ExecutionStorage

  snapshot(): InMemoryProjectionRunStorageSnapshot {
    return structuredClone({ rows: this.rows })
  }

  restore(snapshot: InMemoryProjectionRunStorageSnapshot): void {
    this.rows.clear()
    for (const [key, record] of structuredClone(snapshot.rows)) this.rows.set(key, record)
  }

  async queue(input: QueueProjectionRunInput): Promise<ProjectionRunRecord> {
    return this.runRootOperation(async () => {
      assertProjectionRunQueueInput(input)
      this.assertDatasetVersionIsImmutable(input)
      const key = projectionRunKey(input.projectId, input.id)
      const existing = this.rows.get(key)
      if (existing) {
        throw new ProjectionRunError(
          `[Sixb] Projection run '${input.id}' already exists for project '${input.projectId}'.`
        )
      }
      if (
        [...this.rows.values()].some(
          (run) =>
            run.projectId === input.projectId &&
            run.id !== input.id &&
            run.executionId === input.executionId
        )
      ) {
        throw new ProjectionRunError(
          `[Sixb] Execution '${input.executionId}' already belongs to another Projection run.`
        )
      }
      await assertProjectionRunDurableExecution({
        executions: this.executions,
        projectId: input.projectId,
        executionId: input.executionId,
        runId: input.id,
        projectionId: input.identity.projectionId,
        datasetId: input.identity.datasetVersion.datasetId,
        datasetVersionId: input.identity.datasetVersion.versionId,
      })
      const record = createProjectionRunRecord(input)
      this.rows.set(key, structuredClone(record))
      return publicProjectionRunRecord(record)
    })
  }

  async claimNext(input: ClaimNextRunInput): Promise<TakenRun<ClaimedProjectionRun> | null> {
    return this.runRootOperation(() => {
      const now = new Date()
      const candidates = [...this.rows.values()].map(claimableProjectionRun)

      for (const candidate of selectClaimCandidates(candidates, input.projectId, now, {
        neverStale: true,
      })) {
        const plan = planRunClaim(
          candidate,
          { execution: newRunExecution(now), claimedAt: now },
          this.runningSibling(candidate)
        )
        if (!plan.take) continue

        const record: StoredProjectionRunRecord = {
          ...this.requireRow(input.projectId, candidate.id),
          status: "running",
          attempt: plan.attempt,
          executionToken: plan.execution.token,
          leaseExpiresAt: plan.execution.leaseExpiresAt,
          availableAt: undefined,
          startedAt: plan.startedAt,
          finishedAt: undefined,
        }
        this.rows.set(projectionRunKey(input.projectId, candidate.id), structuredClone(record))
        return { outcome: plan.outcome, run: claimedProjectionRun(record) }
      }

      return null
    })
  }

  async renew(input: RenewRunInput): Promise<boolean> {
    return this.runRootOperation(() => {
      const existing = this.heldRow(input)
      const now = Date.now()
      // A live lease only: a hand-back ends it, so a renewal that lands after finds nothing.
      if (!existing?.leaseExpiresAt || existing.leaseExpiresAt.getTime() <= now) return false

      const leaseExpiresAt = new Date(now + RUN_LEASE_MS)
      this.rows.set(
        projectionRunKey(input.projectId, input.id),
        structuredClone({ ...existing, leaseExpiresAt })
      )
      return true
    })
  }

  async handBack(input: HandBackRunInput): Promise<boolean> {
    return this.runRootOperation(() => {
      const existing = this.heldRow(input)
      if (!existing) return false

      const now = Date.now()
      const record: StoredProjectionRunRecord = {
        ...existing,
        leaseExpiresAt: new Date(now),
        availableAt: new Date(now + (input.retryAfterMs ?? 0)),
        attempt: input.spentAttempt ? existing.attempt : existing.attempt - 1,
      }
      this.rows.set(projectionRunKey(input.projectId, input.id), structuredClone(record))
      return true
    })
  }

  async interrupt(params: { projectId: string; id: string }): Promise<void> {
    return this.runRootOperation(() => {
      const existing = this.requireRow(params.projectId, params.id)
      if (existing.status !== "running") return

      const now = Date.now()
      const record: StoredProjectionRunRecord = {
        ...existing,
        leaseExpiresAt: new Date(now),
        availableAt: new Date(now + INTERRUPTED_RUN_WAIT_MS),
      }
      this.rows.set(projectionRunKey(params.projectId, params.id), structuredClone(record))
    })
  }

  async cancel(input: CancelRunInput): Promise<CancelRunResult<ProjectionRunRecord>> {
    return this.runRootOperation(() => {
      const existing = this.requireRow(input.projectId, input.id)
      const outcome = planRunCancel(existing.status)
      if (outcome !== "cancelled") return { outcome, run: publicProjectionRunRecord(existing) }

      const next: StoredProjectionRunRecord = {
        ...existing,
        ...planProjectionRunCancel(existing, input),
        status: "cancelled",
        executionToken: undefined,
        leaseExpiresAt: undefined,
      }
      this.rows.set(projectionRunKey(input.projectId, input.id), structuredClone(next))
      return { outcome, run: publicProjectionRunRecord(next) }
    })
  }

  /** The running run that `run` must not overlap: one of its projection, if it replaces one. */
  private runningSibling(run: StoredProjectionRunRecord): ClaimableRun | undefined {
    const projectionId = replacementProjectionOf(run)
    if (projectionId === undefined) return undefined

    for (const other of this.rows.values()) {
      const sibling = claimableProjectionRun(other)
      if (
        other.projectId === run.projectId &&
        other.id !== run.id &&
        replacementProjectionOf(other) === projectionId &&
        other.status === "running" &&
        sibling.execution !== undefined
      ) {
        return sibling
      }
    }
    return undefined
  }

  private heldRow(input: RenewRunInput): StoredProjectionRunRecord | undefined {
    const existing = this.rows.get(projectionRunKey(input.projectId, input.id))
    return existing?.status === "running" && existing.executionToken === input.executionToken
      ? existing
      : undefined
  }

  private requireRow(projectId: string, id: string): StoredProjectionRunRecord {
    const existing = this.rows.get(projectionRunKey(projectId, id))
    if (!existing) throw projectionRunNotFound(projectId, id)
    return existing
  }

  async lockForMaterialization(
    input: LockProjectionRunForMaterializationInput,
    options: LockProjectionRunForMaterializationOptions = {}
  ): Promise<ProjectionRunRecord> {
    return this.runRootOperation(() => {
      const run = this.requireExecution(input)
      const leaseOver = run.leaseExpiresAt && run.leaseExpiresAt.getTime() <= Date.now()
      if (leaseOver && !options.updatesRun) throw staleProjectionRunExecution(input.id)
      return publicProjectionRunRecord(run)
    })
  }

  async update(input: UpdateProjectionRunInput): Promise<ProjectionRunRecord> {
    return this.runRootOperation(() => {
      const existing = this.requireExecution(input)
      assertGenericProgressDoesNotAdvanceTelemetry(existing, input.progress)
      const progress = mergeProjectionRunProgress(existing.progress, input.progress)
      const next = {
        ...existing,
        progress,
        ...(input.committed || projectionRunProgressed(existing.progress, progress)
          ? { lastProgress: { at: new Date(), attempt: existing.attempt } }
          : {}),
      }
      this.rows.set(projectionRunKey(input.projectId, input.id), structuredClone(next))
      return publicProjectionRunRecord(next)
    })
  }
  async advanceTelemetryCheckpoint(
    input: AdvanceProjectionTelemetryCheckpointInput
  ): Promise<TelemetryProjectionRunRecord> {
    return this.runRootOperation(() => {
      const existing = this.requireTelemetryExecution(input)
      const advance = advanceProjectionTelemetry(existing, input)
      const next: TelemetryProjectionRunRecord & { readonly executionToken: string } = {
        ...existing,
        progress: advance.progress,
        telemetryCheckpoint: advance.checkpoint,
        missingTarget: undefined,
      }
      this.rows.set(projectionRunKey(input.projectId, input.id), structuredClone(next))
      return publicProjectionRunRecord(next) as TelemetryProjectionRunRecord
    })
  }

  async recordMissingTarget(
    input: RecordProjectionMissingTargetInput
  ): Promise<TelemetryProjectionRunRecord> {
    return this.runRootOperation(() => {
      const existing = this.requireTelemetryExecution(input)
      const next: TelemetryProjectionRunRecord & { readonly executionToken: string } = {
        ...existing,
        missingTarget: assertProjectionMissingTarget(existing, input.missingTarget),
      }
      this.rows.set(projectionRunKey(input.projectId, input.id), structuredClone(next))
      return publicProjectionRunRecord(next) as TelemetryProjectionRunRecord
    })
  }

  async recordAttemptFailure(
    input: RecordProjectionAttemptFailureInput
  ): Promise<ProjectionRunRecord> {
    return this.runRootOperation(() => {
      const existing = this.requireExecution(input)
      const next = { ...existing, error: parseProjectionAttemptFailure(existing, input.error) }
      this.rows.set(projectionRunKey(input.projectId, input.id), structuredClone(next))
      return publicProjectionRunRecord(next)
    })
  }

  async finish(input: FinishProjectionRunInput): Promise<ProjectionRunRecord> {
    return this.runRootOperation(() => {
      const existing = this.requireExecution(input)
      const next = finishProjectionRunRecord(existing, input)
      this.rows.set(projectionRunKey(input.projectId, input.id), structuredClone(next))
      return publicProjectionRunRecord(next)
    })
  }

  async getById(params: { projectId: string; id: string }): Promise<ProjectionRunRecord | null> {
    return this.runRootOperation(() => {
      const record = this.rows.get(projectionRunKey(params.projectId, params.id))
      return record ? publicProjectionRunRecord(record) : null
    })
  }

  async list(input: ListProjectionRunsInput): Promise<ListProjectionRunsResult> {
    return this.runRootOperation(() => {
      assertProjectionRunListWindow(input.limit, "limit")
      assertProjectionRunListWindow(input.offset, "offset")
      const { page, total, hasMore } = paginate(this.matching(input), input)

      return { runs: page.map(publicProjectionRunRecord), hasMore, total }
    })
  }

  async listSpans(input: ListProjectionRunSpansInput): Promise<readonly RunSpan[]> {
    return this.runRootOperation(() =>
      this.matching(input)
        .slice(0, input.limit)
        .map((run) => ({
          id: run.id,
          definitionId: run.identity.projectionId,
          ...runSpanTimes(run),
        }))
    )
  }

  /** The runs `input` matches, in its order and before its page. */
  private matching(input: ListProjectionRunsInput): readonly StoredProjectionRunRecord[] {
    assertProjectionRunNonEmpty(input.projectId, "projectId")
    if (input.statuses?.length === 0 || input.errorCodes?.length === 0) {
      return []
    }

    const order = input.order ?? "desc"
    const statuses = input.statuses ? new Set(input.statuses) : null
    const objectTypeIds = input.objectTypeIds ? new Set(input.objectTypeIds) : null
    const errorCodes = input.errorCodes ? new Set(input.errorCodes) : null
    return [...this.rows.values()]
      .filter((record) => record.projectId === input.projectId)
      .filter((record) =>
        input.projectionId ? record.identity.projectionId === input.projectionId : true
      )
      .filter((record) =>
        input.projectionKind ? record.identity.projectionKind === input.projectionKind : true
      )
      .filter((record) =>
        input.datasetId ? record.identity.datasetVersion.datasetId === input.datasetId : true
      )
      .filter((record) =>
        input.datasetVersionId
          ? record.identity.datasetVersion.versionId === input.datasetVersionId
          : true
      )
      .filter((record) =>
        objectTypeIds
          ? projectionRunObjectTypesVisible(record, (id) => objectTypeIds.has(id))
          : true
      )
      .filter((record) => (statuses ? statuses.has(record.status) : true))
      .filter((record) =>
        errorCodes ? record.error !== undefined && errorCodes.has(record.error.code) : true
      )
      .filter((record) =>
        matchesRunListDateFilters(record, {
          statuses,
          startedAfter: input.startedAfter,
          startedBefore: input.startedBefore,
        })
      )
      .sort((left, right) => compareRuns(left, right, order))
  }

  async findSupersedingRun(
    input: FindSupersedingProjectionRunInput
  ): Promise<ProjectionRunRecord | null> {
    return this.runRootOperation(() => {
      const run = this.rows.get(projectionRunKey(input.projectId, input.id))
      if (!run) throw projectionRunNotFound(input.projectId, input.id)
      const newest = [...this.rows.values()]
        .filter((candidate) => projectionRunSupersedes(candidate, run))
        .sort(
          (left, right) =>
            compareText(
              right.identity.datasetVersion.createdAt,
              left.identity.datasetVersion.createdAt
            ) || compareText(right.id, left.id)
        )[0]
      return newest ? publicProjectionRunRecord(newest) : null
    })
  }

  async listTelemetryWriters(
    input: ListTelemetryWritersInput
  ): Promise<readonly TelemetryProjectionRunRecord[]> {
    return this.runRootOperation(() => {
      const run = this.rows.get(projectionRunKey(input.projectId, input.id))
      if (!run) throw projectionRunNotFound(input.projectId, input.id)
      return selectTelemetryWriters(this.rows.values(), run).map((writer) =>
        requireTelemetryProjectionRun(publicProjectionRunRecord(writer))
      )
    })
  }

  async listLatestByProjectionIds(
    input: ListLatestProjectionRunsInput
  ): Promise<ListLatestProjectionRunsResult> {
    return this.runRootOperation(() => {
      const runs = latestStartedAtByOwnerId(
        [...this.rows.values()].filter(
          (record) => record.projectId === input.projectId && record.status !== "superseded"
        ),
        input.projectionIds,
        (record) => record.identity.projectionId
      )
      return { runs: runs.map(publicProjectionRunRecord) }
    })
  }

  private assertDatasetVersionIsImmutable(input: QueueProjectionRunInput): void {
    for (const candidate of this.rows.values()) {
      if (
        candidate.projectId === input.projectId &&
        candidate.id !== input.id &&
        candidate.identity.datasetVersion.datasetId === input.identity.datasetVersion.datasetId &&
        candidate.identity.datasetVersion.versionId === input.identity.datasetVersion.versionId &&
        candidate.identity.datasetVersion.createdAt !== input.identity.datasetVersion.createdAt
      ) {
        throw immutableDatasetVersionConflict(input.identity)
      }
    }
  }

  private requireExecution(
    input: LockProjectionRunForMaterializationInput
  ): StoredProjectionRunRecord & { readonly executionToken: string } {
    const record = this.requireRunning(input.projectId, input.id)
    assertProjectionRunAttempt(record, input)
    return record
  }

  private requireTelemetryExecution(
    input: LockProjectionRunForMaterializationInput
  ): TelemetryProjectionRunRecord & { readonly executionToken: string } {
    const record = this.requireExecution(input)
    return requireTelemetryProjectionRun(record)
  }

  private requireRunning(projectId: string, id: string): StoredProjectionRunRecord {
    assertProjectionRunNonEmpty(projectId, "projectId")
    assertProjectionRunNonEmpty(id, "id")
    const record = this.rows.get(projectionRunKey(projectId, id))
    if (!record) {
      throw projectionRunNotFound(projectId, id)
    }
    assertProjectionRunRunning(record)
    return record
  }
}

export interface InMemoryProjectionRunStorageSnapshot {
  readonly rows: Map<string, StoredProjectionRunRecord>
}
