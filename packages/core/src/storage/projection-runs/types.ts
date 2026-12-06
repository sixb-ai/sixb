import type { SixbFailure } from "../../errors/types"
import type {
  PinnedDatasetVersion,
  ProjectionExecution,
  ProjectionMaterializationIdentity,
  ProjectionRunTerminalDecision,
} from "../../materialization/model"
import type {
  LinkProjectionTarget,
  ObjectProjectionTarget,
  ProjectionKind,
  ProjectionRunFailureCode,
  ProjectionTarget,
} from "../../projections/types"
import type {
  ClaimNextRunInput,
  HandBackRunInput,
  RenewRunInput,
  RunExecution,
  TakenRun,
} from "../run-claim"

export type { ProjectionRunFailureCode } from "../../projections/types"
export { PROJECTION_RUN_FAILURE_CODES } from "../../projections/types"

/**
 * `superseded` ends a replacement run whose output would be stale on arrival: a run of the same
 * projection pinned to a later dataset version exists and has not failed. Telemetry runs append
 * readings rather than replace a source, so none is ever superseded.
 */
export type ProjectionRunStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "superseded"

export interface ProjectionRunProgress {
  /** Physical immutable-version rows consumed, before normalization or semantic materialization. */
  readonly sourceRowsRead: number
  /** Physical rows intentionally skipped because a required mapped value was blank. */
  readonly sourceRowsSkipped: number
  /** Maximum complete change records consumed by one incremental attempt; not a recovery cursor. */
  readonly sourceChangesRead?: number
}

const progressKeyFlags: Record<keyof ProjectionRunProgress, true> = {
  sourceRowsRead: true,
  sourceRowsSkipped: true,
  sourceChangesRead: true,
}

export const PROJECTION_RUN_PROGRESS_KEYS = Object.keys(
  progressKeyFlags
) as readonly (keyof ProjectionRunProgress)[]

export function zeroProjectionRunProgress(): ProjectionRunProgress {
  return { sourceRowsRead: 0, sourceRowsSkipped: 0 }
}

export interface ProjectionTelemetryCheckpoint {
  readonly fixedBatchSize: number
  readonly nextBatchOrdinal: number
  readonly nextRowOffset: number
  readonly inputExhausted: boolean
}

/**
 * The object a telemetry batch is waiting for, and when this run first found it missing.
 *
 * A projection's dataset can legitimately be materialized before the objects it references, so
 * the run waits instead of failing. The wait needs a start, and the run has no other durable one:
 * `startedAt` is when the run began, which on a batched projection is long before the batch that
 * cannot commit, and `attempt` counts every reclaim including the ones an unreachable queue caused.
 *
 * Cleared by any committed batch, so a run that is making progress never carries a stale wait.
 */
export interface ProjectionMissingTarget {
  readonly objectTypeId: string
  readonly objectId: string
  /** The batch that could not commit because of it. */
  readonly batchOrdinal: number
  readonly firstSeenAt: Date
}

interface ProjectionRunRecordBase {
  readonly id: string
  readonly projectId: string
  readonly executionId: string
  readonly status: ProjectionRunStatus
  readonly attempt: number
  /** Until when the execution holding the run is known to live. */
  readonly queueLeaseExpiresAt?: Date
  readonly progress: ProjectionRunProgress
  readonly queuedAt: Date
  readonly startedAt?: Date
  readonly finishedAt?: Date
  /**
   * The run's most recent failure, read with its status: on a `running` run, why its last attempt
   * failed while it waits to be tried again; on a `failed` or `cancelled` run, why it ended. Cleared when
   * the run succeeds or is superseded, so a present error always describes something current.
   */
  readonly error?: SixbFailure<ProjectionRunFailureCode>
}

type ProjectionIdentity<TKind extends ProjectionKind> = Extract<
  ProjectionMaterializationIdentity,
  { readonly projectionKind: TKind }
>

export type ObjectProjectionRunRecord = ProjectionRunRecordBase & {
  readonly identity: ProjectionIdentity<"object">
  readonly target: ObjectProjectionTarget
  readonly telemetryCheckpoint?: never
  readonly missingTarget?: never
}

export type LinkProjectionRunRecord = ProjectionRunRecordBase & {
  readonly identity: ProjectionIdentity<"link">
  readonly target: LinkProjectionTarget
  readonly telemetryCheckpoint?: never
  readonly missingTarget?: never
}

export type TelemetryProjectionRunRecord = ProjectionRunRecordBase & {
  readonly identity: ProjectionIdentity<"telemetry">
  readonly target: ObjectProjectionTarget
  readonly telemetryCheckpoint: ProjectionTelemetryCheckpoint
  /**
   * Only telemetry carries this: `MaterializationObjectNotFoundError` is raised by telemetry
   * validation alone, and only a batched protocol has a checkpoint to anchor the wait to.
   */
  readonly missingTarget?: ProjectionMissingTarget
}

/** Durable projection lifecycle state. The execution token is deliberately returned separately. */
export type ProjectionRunRecord =
  | ObjectProjectionRunRecord
  | LinkProjectionRunRecord
  | TelemetryProjectionRunRecord

export function projectionRunObjectTypesVisible(
  run: ProjectionRunRecord,
  canView: (objectTypeId: string) => boolean
): boolean {
  const target: ProjectionTarget = run.target
  if ("sourceObjectTypeId" in target) {
    return canView(target.sourceObjectTypeId) && canView(target.targetObjectTypeId)
  }
  return canView(target.objectTypeId)
}

interface ProjectionRunAdmissionBase {
  readonly id: string
  readonly projectId: string
  readonly executionId: string
  readonly queuedAt?: Date
}

export type QueueProjectionRunInput =
  | (ProjectionRunAdmissionBase & {
      readonly identity: ProjectionIdentity<"object">
      readonly target: ObjectProjectionRunRecord["target"]
      readonly fixedBatchSize?: never
    })
  | (ProjectionRunAdmissionBase & {
      readonly identity: ProjectionIdentity<"link">
      readonly target: LinkProjectionRunRecord["target"]
      readonly fixedBatchSize?: never
    })
  | (ProjectionRunAdmissionBase & {
      readonly identity: ProjectionIdentity<"telemetry">
      readonly target: TelemetryProjectionRunRecord["target"]
      readonly fixedBatchSize: number
    })

export type StartOrReclaimProjectionRunInput = QueueProjectionRunInput extends infer TInput
  ? TInput extends QueueProjectionRunInput
    ? Omit<TInput, "executionId" | "queuedAt"> & {
        readonly startedAt?: Date
        /** The execution taking the run. Without one, the store makes a token, holding no lease. */
        readonly execution?: RunExecution
      }
    : never
  : never

export interface ProjectionRunClaim {
  readonly run: ProjectionRunRecord
  readonly execution: ProjectionExecution
}

/** A run `claimNext` took, with the execution that now holds it. Only a claim shows the token. */
export type ClaimedProjectionRun = ProjectionRunRecord & { readonly execution: RunExecution }

export interface LockProjectionRunForMaterializationInput {
  readonly id: string
  readonly projectId: string
  readonly executionToken: string
  readonly identity: ProjectionMaterializationIdentity
}

export interface UpdateProjectionRunInput extends LockProjectionRunForMaterializationInput {
  readonly progress: Partial<ProjectionRunProgress>
}

export type FinishProjectionRunInput = ProjectionRunTerminalDecision &
  LockProjectionRunForMaterializationInput & {
    readonly finishedAt?: Date
    readonly progress?: Partial<ProjectionRunProgress>
  }

export interface AdvanceProjectionTelemetryCheckpointInput
  extends LockProjectionRunForMaterializationInput {
  /** Must equal the run's current nextBatchOrdinal. */
  readonly batchOrdinal: number
  /** Physical dataset rows consumed by this batch, including skipped rows. */
  readonly batchRowCount: number
  /** Physical rows intentionally skipped inside this batch. */
  readonly batchRowsSkipped: number
  /** True when this batch consumed the final row of the immutable dataset version. */
  readonly inputExhausted: boolean
}

export interface RecordProjectionMissingTargetInput
  extends LockProjectionRunForMaterializationInput {
  readonly missingTarget: ProjectionMissingTarget
}

export interface RecordProjectionAttemptFailureInput
  extends LockProjectionRunForMaterializationInput {
  readonly error: SixbFailure<ProjectionRunFailureCode>
}

export interface FindSupersedingProjectionRunInput {
  readonly projectId: string
  /** The run that may be superseded. */
  readonly id: string
}

export interface ListProjectionRunsInput {
  readonly projectId: string
  readonly projectionId?: string
  readonly projectionKind?: ProjectionKind
  readonly datasetId?: string
  readonly datasetVersionId?: string
  /**
   * Viewable object type ids. A run is included only if every target type is present. Omit for an
   * unrestricted internal execution; an empty set matches no runs.
   */
  readonly objectTypeIds?: readonly string[]
  readonly statuses?: readonly ProjectionRunStatus[]
  /** Runs whose recorded `error` has one of these codes; an empty set matches no runs. */
  readonly errorCodes?: readonly ProjectionRunFailureCode[]
  readonly startedAfter?: Date
  readonly startedBefore?: Date
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

export interface ListProjectionRunsResult {
  readonly runs: readonly ProjectionRunRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface ListQueuedProjectionRunsInput {
  readonly projectId: string
  /** Runs queued at or before this. */
  readonly queuedBefore: Date
  readonly limit: number
}

export interface CancelQueuedProjectionRunInput {
  readonly projectId: string
  readonly id: string
  readonly error: SixbFailure<ProjectionRunFailureCode>
}

export interface ListLatestProjectionRunsInput {
  readonly projectId: string
  readonly projectionIds: readonly string[]
}

export interface ListLatestProjectionRunsResult {
  readonly runs: readonly ProjectionRunRecord[]
}

export interface ProjectionRunStorage {
  queue(input: QueueProjectionRunInput): Promise<ProjectionRunRecord>
  /**
   * Takes the oldest ready run: a queued one, or a running one whose lease ended, once any delay
   * its hand-back set has passed. Runs of one projection may run side by side: each replaces its
   * source against its own dataset version, and a stale one is superseded when it is taken.
   */
  claimNext(input: ClaimNextRunInput): Promise<TakenRun<ClaimedProjectionRun> | null>
  /** Extends the lease by `RUN_LEASE_MS`. False once the token no longer holds a running run. */
  renew(input: RenewRunInput): Promise<boolean>
  /**
   * Lets the next claim take the run, which resumes from its progress. False, and nothing changes,
   * once the token no longer holds a running run: the run ended, or another claim took it.
   */
  handBack(input: HandBackRunInput): Promise<boolean>
  /** Takes this run for one execution. Fixtures use it to hold a run without a worker. */
  startOrReclaim(input: StartOrReclaimProjectionRunInput): Promise<ProjectionRunClaim>
  /** Transactionally fences the current execution before ontology materialization writes. */
  lockForMaterialization(
    input: LockProjectionRunForMaterializationInput
  ): Promise<ProjectionRunRecord>
  /** Updates physical source progress only. */
  update(input: UpdateProjectionRunInput): Promise<ProjectionRunRecord>
  /**
   * Advances telemetry progress atomically with the corresponding ontology commit.
   *
   * Clears any recorded missing target: a batch that commits is a batch that was not waiting.
   */
  advanceTelemetryCheckpoint(
    input: AdvanceProjectionTelemetryCheckpointInput
  ): Promise<TelemetryProjectionRunRecord>
  /** Records the object a telemetry batch is waiting for, so the wait has a durable start. */
  recordMissingTarget(
    input: RecordProjectionMissingTargetInput
  ): Promise<TelemetryProjectionRunRecord>
  /**
   * Records the failure of the current attempt as the `error` of a run that stays `running` to be
   * retried. Fenced like every other write: an execution that lost the run cannot overwrite the
   * failure of the one that holds it now. A later claim keeps it until the run ends.
   */
  recordAttemptFailure(input: RecordProjectionAttemptFailureInput): Promise<ProjectionRunRecord>
  /** Telemetry success also records the worker's EOF observation atomically. */
  finish(input: FinishProjectionRunInput): Promise<ProjectionRunRecord>
  /**
   * The newest replacement run of the same projection that makes this one stale: pinned to a
   * later dataset version, and queued, running, or succeeded. A failed or cancelled run replaces
   * nothing, so it supersedes nothing either. Null for a telemetry run.
   */
  findSupersedingRun(input: FindSupersedingProjectionRunInput): Promise<ProjectionRunRecord | null>
  /** Runs no claim has taken yet, oldest first. */
  listQueued(input: ListQueuedProjectionRunsInput): Promise<readonly ProjectionRunRecord[]>
  /**
   * Ends a run no claim took, `cancelled`. It needs no token: nothing holds a queued run, nor has
   * staged anything for it. Null, and nothing changes, once a claim took the run or it ended.
   */
  cancelQueued(input: CancelQueuedProjectionRunInput): Promise<ProjectionRunRecord | null>
  getById(params: { projectId: string; id: string }): Promise<ProjectionRunRecord | null>
  list(input: ListProjectionRunsInput): Promise<ListProjectionRunsResult>
  /** Superseded runs are skipped: the run that superseded them is the one that matters. */
  listLatestByProjectionIds(
    input: ListLatestProjectionRunsInput
  ): Promise<ListLatestProjectionRunsResult>
}

export type {
  LinkProjectionTarget,
  ObjectProjectionTarget,
  PinnedDatasetVersion,
  ProjectionExecution,
  ProjectionKind,
  ProjectionMaterializationIdentity,
  ProjectionTarget,
}
