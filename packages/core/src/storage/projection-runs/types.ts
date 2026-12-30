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
  CancelRunInput,
  CancelRunResult,
  ClaimNextRunInput,
  HandBackRunInput,
  RenewRunInput,
  RunExecution,
  TakenRun,
} from "../run-claim"
import type { RunSpan } from "../run-listing"

export type { ProjectionRunFailureCode } from "../../projections/types"
export { PROJECTION_RUN_FAILURE_CODES } from "../../projections/types"

/**
 * `superseded` ends a replacement run whose output would be stale on arrival: a run of the same
 * projection pinned to a later dataset version exists and has not failed. Telemetry runs append
 * readings rather than replace a source, so none is ever superseded.
 */
export type ProjectionRunStatus =
  "queued" | "running" | "succeeded" | "failed" | "cancelled" | "superseded"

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
  /**
   * Offset in the dataset version of the next row to read. A run that starts after rows already
   * applied reads fewer rows than this: its progress counts the rows it read.
   */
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

export interface ProjectionRunLastProgress {
  readonly at: Date
  readonly attempt: number
}

interface ProjectionRunRecordBase {
  readonly id: string
  readonly projectId: string
  readonly executionId: string
  readonly status: ProjectionRunStatus
  readonly attempt: number
  /** Until when the execution holding the run is known to live. */
  readonly leaseExpiresAt?: Date
  readonly progress: ProjectionRunProgress
  /**
   * When the run last got further than it had before, and in which attempt: it read past what it
   * had read, as every attempt reads its version again from the start, or it committed part of
   * it. Absent until the run first gets that far; a telemetry run's checkpoint says how far it got
   * instead.
   */
  readonly lastProgress?: ProjectionRunLastProgress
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
  ObjectProjectionRunRecord | LinkProjectionRunRecord | TelemetryProjectionRunRecord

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

export interface LockProjectionRunForMaterializationOptions {
  /**
   * The transaction updates the run before it commits, as a telemetry batch advances its
   * checkpoint and a finish ends it, so it has the run to itself from here on: what it reads next
   * shows every commit of the run that was still landing. Without it, a provider may let such
   * transactions in side by side: one would decide without the other's commit, then both would wait
   * for each other to update the run.
   */
  readonly updatesRun?: boolean
}

export interface UpdateProjectionRunInput extends LockProjectionRunForMaterializationInput {
  readonly progress: Partial<ProjectionRunProgress>
  /** The attempt committed part of its version: it got further, whatever it had read before. */
  readonly committed?: boolean
}

export type FinishProjectionRunInput = ProjectionRunTerminalDecision &
  LockProjectionRunForMaterializationInput & {
    readonly finishedAt?: Date
    readonly progress?: Partial<ProjectionRunProgress>
  }

export interface AdvanceProjectionTelemetryCheckpointInput extends LockProjectionRunForMaterializationInput {
  /** Must equal the run's current nextBatchOrdinal. */
  readonly batchOrdinal: number
  /**
   * Offset in the dataset version of the batch's first row; the run's nextRowOffset when omitted.
   * Only a run's first batch may start past it: after rows the projection already applied.
   */
  readonly batchRowOffset?: number
  /** Physical dataset rows consumed by this batch, including skipped rows. */
  readonly batchRowCount: number
  /** Physical rows intentionally skipped inside this batch. */
  readonly batchRowsSkipped: number
  /** True when this batch consumed the final row of the immutable dataset version. */
  readonly inputExhausted: boolean
}

export interface RecordProjectionMissingTargetInput extends LockProjectionRunForMaterializationInput {
  readonly missingTarget: ProjectionMissingTarget
}

export interface RecordProjectionAttemptFailureInput extends LockProjectionRunForMaterializationInput {
  readonly error: SixbFailure<ProjectionRunFailureCode>
}

export interface FindSupersedingProjectionRunInput {
  readonly projectId: string
  /** The run that may be superseded. */
  readonly id: string
}

export interface ListTelemetryWritersInput {
  readonly projectId: string
  /** The telemetry run about to read. */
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

/** The runs a listing with the same filters returns, the newest `limit` of them. */
export type ListProjectionRunSpansInput = Omit<ListProjectionRunsInput, "offset" | "order">

export interface ListProjectionRunsResult {
  readonly runs: readonly ProjectionRunRecord[]
  readonly hasMore: boolean
  readonly total: number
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
   * its hand-back set has passed. One replacement run of a projection runs at a time: a queued one
   * waits while another holds a lease, even a lapsed one, until that run resumes or ends.
   * Telemetry runs append readings, so they run side by side.
   */
  claimNext(input: ClaimNextRunInput): Promise<TakenRun<ClaimedProjectionRun> | null>
  /** Extends the lease by `RUN_LEASE_MS`. False once the token no longer holds a running run. */
  renew(input: RenewRunInput): Promise<boolean>
  /**
   * Lets the next claim take the run, which resumes from its progress. False, and nothing changes,
   * once the token no longer holds a running run: the run ended, or another claim took it.
   */
  handBack(input: HandBackRunInput): Promise<boolean>
  /**
   * Ends the lease of a running run, whoever holds it: its execution starts no other commit, and a
   * claim may take the run after a minute. A cancel does this first, on its own: it would otherwise
   * wait for as long as the run's commits overlap. False when the run is not running.
   */
  interrupt(params: { readonly projectId: string; readonly id: string }): Promise<boolean>
  /**
   * Ends the run for whichever execution holds it, once the commits it has open are over. Never
   * `saving`: what each commit wrote is recorded with it. One that never started counts as started
   * and over at once.
   */
  cancel(input: CancelRunInput): Promise<CancelRunResult<ProjectionRunRecord>>
  /**
   * Transactionally fences the current execution before ontology materialization writes: no other
   * execution takes the run until the transaction ends. Unless the transaction updates the run, it
   * is refused once the lease is over.
   */
  lockForMaterialization(
    input: LockProjectionRunForMaterializationInput,
    options?: LockProjectionRunForMaterializationOptions
  ): Promise<ProjectionRunRecord>
  /**
   * Updates physical source progress only. Progress past what the run had read, or an attempt that
   * `committed`, records when and in which attempt the run last got further (`lastProgress`).
   */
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
  /**
   * The runs the projection's readings rest on as a telemetry run starts, of those that committed
   * a batch: the last to start that succeeded, and every other that had not ended by then. The run
   * itself is left out. Empty when none succeeded.
   */
  listTelemetryWriters(
    input: ListTelemetryWritersInput
  ): Promise<readonly TelemetryProjectionRunRecord[]>
  getById(params: { projectId: string; id: string }): Promise<ProjectionRunRecord | null>
  list(input: ListProjectionRunsInput): Promise<ListProjectionRunsResult>
  /** When each of the same runs ran and how it ended, the newest first: enough to draw them. */
  listSpans(input: ListProjectionRunSpansInput): Promise<readonly RunSpan[]>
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
