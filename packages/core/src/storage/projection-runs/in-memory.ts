import { randomUUID } from "node:crypto"
import type { ExecutionStorage } from "../executions"
import type { AssertSourceMaterializationExecutionInput } from "../ontology/sources"
import {
  type ClaimNextRunInput,
  type HandBackRunInput,
  newRunExecution,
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
} from "../run-listing"
import { ProjectionRunError } from "./errors"
import {
  advanceProjectionTelemetry,
  assertGenericProgressDoesNotAdvanceTelemetry,
  assertProjectionMissingTarget,
  assertProjectionRunAttempt,
  assertProjectionRunDurableExecution,
  assertProjectionRunIdentityMatches,
  assertProjectionRunListWindow,
  assertProjectionRunNonEmpty,
  assertProjectionRunQueueInput,
  assertProjectionRunRunning,
  assertProjectionRunStartInput,
  cancelQueuedProjectionRunRecord,
  claimableProjectionRun,
  claimedProjectionRun,
  createProjectionRunClaim,
  createProjectionRunRecord,
  finishProjectionRunRecord,
  immutableDatasetVersionConflict,
  mergeProjectionRunProgress,
  parseProjectionAttemptFailure,
  planProjectionRunReclaim,
  projectionRunNotFound,
  projectionRunSupersedes,
  publicProjectionRunRecord,
  requireTelemetryProjectionRun,
  type StoredProjectionRunRecord,
  staleProjectionRunExecution,
} from "./provider"
import {
  type AdvanceProjectionTelemetryCheckpointInput,
  type CancelQueuedProjectionRunInput,
  type ClaimedProjectionRun,
  type FindSupersedingProjectionRunInput,
  type FinishProjectionRunInput,
  type ListLatestProjectionRunsInput,
  type ListLatestProjectionRunsResult,
  type ListProjectionRunsInput,
  type ListProjectionRunsResult,
  type ListQueuedProjectionRunsInput,
  type LockProjectionRunForMaterializationInput,
  type ProjectionRunClaim,
  type ProjectionRunRecord,
  type ProjectionRunStorage,
  projectionRunObjectTypesVisible,
  type QueueProjectionRunInput,
  type RecordProjectionAttemptFailureInput,
  type RecordProjectionMissingTargetInput,
  type StartOrReclaimProjectionRunInput,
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

  async startOrReclaim(input: StartOrReclaimProjectionRunInput): Promise<ProjectionRunClaim> {
    return this.runRootOperation(() => {
      assertProjectionRunStartInput(input)
      const key = projectionRunKey(input.projectId, input.id)
      const existing = this.rows.get(key)
      if (!existing) throw projectionRunNotFound(input.projectId, input.id)
      const attempt = planProjectionRunReclaim(existing, input).attempt
      const record: StoredProjectionRunRecord = {
        ...existing,
        status: "running",
        attempt,
        // A fresh token per claim fences every earlier execution of this run.
        executionToken: input.execution?.token ?? randomUUID(),
        leaseExpiresAt: input.execution?.leaseExpiresAt,
        availableAt: undefined,
        startedAt: existing.startedAt ?? new Date(input.startedAt ?? new Date()),
        finishedAt: undefined,
      }

      this.rows.set(key, structuredClone(record))
      return createProjectionRunClaim(record)
    })
  }

  async claimNext(input: ClaimNextRunInput): Promise<TakenRun<ClaimedProjectionRun> | null> {
    return this.runRootOperation(() => {
      const now = new Date()
      const candidates = [...this.rows.values()].map(claimableProjectionRun)

      for (const candidate of selectClaimCandidates(candidates, input.projectId, now, {
        resumesLapsedRuns: true,
      })) {
        const plan = planRunClaim(candidate, { execution: newRunExecution(now), claimedAt: now })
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
    input: LockProjectionRunForMaterializationInput
  ): Promise<ProjectionRunRecord> {
    return this.runRootOperation(() => publicProjectionRunRecord(this.requireExecution(input)))
  }

  /** @internal The caller must already hold InMemoryStorage's root operation lock. */
  assertSourceMaterializationExecutionUnlocked(
    input: AssertSourceMaterializationExecutionInput
  ): void {
    assertProjectionRunNonEmpty(input.source.projectionId, "projectionId")
    assertProjectionRunNonEmpty(input.execution.executionToken, "executionToken")
    const record = this.requireRunning(input.projectId, input.execution.projectionRunId)
    if (
      record.identity.projectionId !== input.source.projectionId ||
      record.identity.protocol !== "replacement"
    ) {
      throw new ProjectionRunError(
        `[Sixb] Projection run '${record.id}' does not own replacement source '${input.source.projectionId}'.`
      )
    }
    if (record.executionToken !== input.execution.executionToken) {
      throw staleProjectionRunExecution(record.id)
    }
    if (input.identity) {
      assertProjectionRunIdentityMatches(record, {
        projectionId: input.source.projectionId,
        ...input.identity,
      })
    }
  }

  async update(input: UpdateProjectionRunInput): Promise<ProjectionRunRecord> {
    return this.runRootOperation(() => {
      const existing = this.requireExecution(input)
      assertGenericProgressDoesNotAdvanceTelemetry(existing, input.progress)
      const next = {
        ...existing,
        progress: mergeProjectionRunProgress(existing.progress, input.progress),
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

  async listQueued(input: ListQueuedProjectionRunsInput): Promise<readonly ProjectionRunRecord[]> {
    return this.runRootOperation(() =>
      [...this.rows.values()]
        .filter(
          (record) =>
            record.projectId === input.projectId &&
            record.status === "queued" &&
            record.queuedAt.getTime() <= input.queuedBefore.getTime()
        )
        .sort(
          (left, right) =>
            left.queuedAt.getTime() - right.queuedAt.getTime() || left.id.localeCompare(right.id)
        )
        .slice(0, input.limit)
        .map(publicProjectionRunRecord)
    )
  }

  async cancelQueued(input: CancelQueuedProjectionRunInput): Promise<ProjectionRunRecord | null> {
    return this.runRootOperation(() => {
      const key = projectionRunKey(input.projectId, input.id)
      const existing = this.rows.get(key)
      if (existing?.status !== "queued") return null

      const next = cancelQueuedProjectionRunRecord(existing, input.error)
      this.rows.set(key, structuredClone(next))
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
      assertProjectionRunNonEmpty(input.projectId, "projectId")
      assertProjectionRunListWindow(input.limit, "limit")
      assertProjectionRunListWindow(input.offset, "offset")
      if (input.statuses?.length === 0 || input.errorCodes?.length === 0) {
        return { runs: [], hasMore: false, total: 0 }
      }

      const order = input.order ?? "desc"
      const offset = input.offset ?? 0
      const limit = input.limit ?? this.rows.size
      const statuses = input.statuses ? new Set(input.statuses) : null
      const objectTypeIds = input.objectTypeIds ? new Set(input.objectTypeIds) : null
      const errorCodes = input.errorCodes ? new Set(input.errorCodes) : null
      const filtered = [...this.rows.values()]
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

      const total = filtered.length
      const runs = filtered.slice(offset, offset + limit).map(publicProjectionRunRecord)
      return { runs, hasMore: offset + runs.length < total, total }
    })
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
