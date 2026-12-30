import type { SixbErrorCode, SixbFailure } from "../../errors/types"
import type { JsonValue } from "../../json"
import type { DatasetVersionRef, DatasetWriteMode } from "../../lake-storage"
import type {
  CancelLostRunInput,
  CancelRunInput,
  CancelRunResult,
  ClaimNextRunInput,
  HandBackRunInput,
  ListLostRunsInput,
  RenewRunInput,
  RunExecution,
  TakenRun,
} from "../run-claim"
import type { RequestedRun, RunJoinStorage } from "../run-joins"
import type { RunSpan } from "../run-listing"

export type SyncRunMode = DatasetWriteMode | "merge"

export type SyncRunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled"
/** Error codes a sync run can persist and expose through its public contract. */
export const SYNC_RUN_FAILURE_CODES = [
  "internal.unexpected",
  "runtime.cancelled",
  "queue.enqueue_failed",
  "sync.execution_failed",
  "connector.authorization_required",
  "branch.refused",
] as const satisfies readonly [SixbErrorCode, ...SixbErrorCode[]]

export type SyncRunFailureCode = (typeof SYNC_RUN_FAILURE_CODES)[number]

export interface SyncRunRecord {
  readonly id: string
  readonly projectId: string
  readonly executionId: string
  readonly syncId: string
  /** The one connection this run reads, on a sync of an OAuth connector. */
  readonly connectionId?: string
  readonly datasetId: string
  readonly mode: SyncRunMode
  readonly status: SyncRunStatus
  /** Executions this run has used up. 0 until one takes it. */
  readonly attempt: number
  /** Absent unless a worker holds the run. */
  readonly execution?: RunExecution
  /** Until when a hand-back holds the run back from the next claim. */
  readonly availableAt?: Date
  /** When an execution last got as far as its commit. Before that, no commit can have landed. */
  readonly commitPreparedAt?: Date
  readonly queuedAt: Date
  readonly startedAt?: Date
  readonly finishedAt?: Date
  /** Source items successfully consumed. Merge runs count both upserts and deletes. */
  readonly rowsRead?: number
  readonly output?: DatasetVersionRef
  readonly expectedLatestVersionId?: string
  readonly commitMessage?: string
  readonly error?: SixbFailure<SyncRunFailureCode>
  /** On a running run, what its commit will have read if that commit lands. */
  readonly checkpoint?: JsonValue
}

export interface QueueSyncRunInput {
  readonly id: string
  readonly projectId: string
  readonly executionId: string
  readonly syncId: string
  readonly connectionId?: string
  readonly datasetId: string
  readonly mode: SyncRunMode
  readonly queuedAt?: Date
  readonly expectedLatestVersionId?: string
  readonly commitMessage?: string
}

/** What a run writes just before its lake commit, which leaves it nothing else to record. */
export interface PrepareSyncRunCommitInput {
  readonly id: string
  readonly projectId: string
  readonly executionToken: string
  readonly rowsRead: number
  readonly checkpoint?: JsonValue
  /** Defaults to now. */
  readonly preparedAt?: Date
}

export type FinishSyncRunInput =
  | {
      readonly id: string
      readonly projectId: string
      readonly executionToken?: string
      readonly status: "succeeded"
      readonly finishedAt?: Date
      /** Source items successfully consumed. Merge runs count both upserts and deletes. */
      readonly rowsRead: number
      /** Absent when a successful run has no dataset version to reference. */
      readonly output?: DatasetVersionRef
      readonly checkpoint?: JsonValue
    }
  | {
      readonly id: string
      readonly projectId: string
      readonly executionToken?: string
      readonly status: "failed"
      readonly finishedAt?: Date
      /** Source items successfully consumed before the failure or cancellation. */
      readonly rowsRead?: number
      readonly error: SixbFailure<SyncRunFailureCode>
    }
  | {
      readonly id: string
      readonly projectId: string
      readonly executionToken?: string
      readonly status: "cancelled"
      readonly finishedAt?: Date
      /** Source items successfully consumed before cancellation. */
      readonly rowsRead?: number
      readonly error?: SixbFailure<SyncRunFailureCode>
    }

export interface ListSyncRunsInput {
  readonly projectId: string
  readonly syncId?: string
  readonly syncIds?: readonly string[]
  /** Runs of this connection. `null` lists the runs that read no single connection. */
  readonly connectionId?: string | null
  /**
   * The connections whose runs are listed. Runs of any other connection are left out; runs that
   * read no single connection always stay. Omitted, nothing is left out.
   */
  readonly visibleConnectionIds?: readonly string[]
  readonly datasetId?: string
  readonly statuses?: readonly SyncRunStatus[]
  readonly startedAfter?: Date
  readonly startedBefore?: Date
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

/** The runs a listing with the same filters returns, the newest `limit` of them. */
export type ListSyncRunSpansInput = Omit<ListSyncRunsInput, "offset" | "order">

export interface ListSyncRunsResult {
  readonly runs: readonly SyncRunRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface ListLatestSyncRunsInput {
  readonly projectId: string
  readonly syncIds: readonly string[]
  /**
   * The connections whose runs are listed. Runs of any other connection are left out; runs that
   * read no single connection always stay. Omitted, nothing is left out.
   */
  readonly visibleConnectionIds?: readonly string[]
}

export interface ListLatestSyncRunsResult {
  readonly runs: readonly SyncRunRecord[]
}

export interface ListLatestSyncConnectionRunsInput {
  readonly projectId: string
  readonly syncIds: readonly string[]
  /** Only these connections. Omitted, every connection of the syncs. */
  readonly connectionIds?: readonly string[]
}

export interface SyncRunStorage {
  /** The requests that joined a run instead of queueing their own, by the run id each asked for. */
  readonly joins: RunJoinStorage

  queue(input: QueueSyncRunInput): Promise<SyncRunRecord>
  /**
   * Takes the oldest run a worker can start or resume, or returns null when none is ready. One run
   * of a Sync runs at a time, whichever connection it reads: a checkpoint is one cursor, and two
   * runs reading from it would read the same rows. Runs of different connections also commit to
   * one dataset, and a merge run's commit fails if anything committed since its read began.
   */
  claimNext(input: ClaimNextRunInput): Promise<TakenRun<SyncRunRecord> | null>
  /** Extends the lease by `RUN_LEASE_MS`. False once the token no longer holds a running run. */
  renew(input: RenewRunInput): Promise<boolean>
  /**
   * Lets the next claim take the run. False, and nothing changes, once the token no longer holds a
   * running run: the run ended, or another claim took it.
   */
  handBack(input: HandBackRunInput): Promise<boolean>
  listLost(input: ListLostRunsInput): Promise<readonly SyncRunRecord[]>
  /** Null when a claim took the run since `listLost` returned it. */
  cancelLost(input: CancelLostRunInput): Promise<SyncRunRecord | null>
  /** A run that prepared its commit is `saving`: a cancel ends it before that, or not at all. */
  cancel(input: CancelRunInput): Promise<CancelRunResult<SyncRunRecord>>
  /** Refused once the run was cancelled, so what a cancelled run read never reaches the lake. */
  prepareCommit(input: PrepareSyncRunCommitInput): Promise<SyncRunRecord>
  finish(input: FinishSyncRunInput): Promise<SyncRunRecord>
  getById(params: { projectId: string; id: string }): Promise<SyncRunRecord | null>
  list(input: ListSyncRunsInput): Promise<ListSyncRunsResult>
  /** When each of the same runs ran and how it ended, the newest first: enough to draw them. */
  listSpans(input: ListSyncRunSpansInput): Promise<readonly RunSpan[]>
  listLatestBySyncIds(input: ListLatestSyncRunsInput): Promise<ListLatestSyncRunsResult>
  /** The latest run of each sync and connection, among runs that read one connection. */
  listLatestByConnection(
    input: ListLatestSyncConnectionRunsInput
  ): Promise<ListLatestSyncRunsResult>

  /**
   * The oldest run of this Sync and connection that has not started. In a transaction, it also
   * holds the pair until the transaction ends: requests that join a run are admitted one at a time
   * per pair, so two cannot each find none and queue two. A store that runs one write transaction
   * at a time has nothing to hold.
   */
  oldestQueued(input: OldestQueuedSyncRunInput): Promise<SyncRunRecord | null>
  /**
   * In a transaction, holds a run id until the transaction ends: requests for one run id are
   * admitted one at a time, so a repeat finds the run or the join the first one recorded.
   */
  lockRunId(params: { projectId: string; id: string }): Promise<void>
  /** What a run id names: its run, or the join a request recorded under it. */
  getRequested(params: { projectId: string; id: string }): Promise<RequestedRun<SyncRunRecord>>
}

export interface OldestQueuedSyncRunInput {
  readonly projectId: string
  readonly syncId: string
  /** The connection the run reads. Omitted, a run that reads no single connection. */
  readonly connectionId?: string
  /** Leaves out the runs queued by this: the sweeper ends them, so no claim ever starts one. */
  readonly queuedAfter: Date
}
