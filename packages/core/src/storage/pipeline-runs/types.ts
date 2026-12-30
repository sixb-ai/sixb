import type { SixbErrorCode, SixbFailure } from "../../errors/types"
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

export type PipelineRunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled"
export type PipelineStepRunStatus = Exclude<PipelineRunStatus, "queued">
/** Error codes a pipeline or pipeline-step run can persist and expose. */
export const PIPELINE_RUN_FAILURE_CODES = [
  "internal.unexpected",
  "runtime.cancelled",
  "queue.enqueue_failed",
  "pipeline.step_failed",
  "pipeline.inputs_not_ready",
] as const satisfies readonly [SixbErrorCode, ...SixbErrorCode[]]

export type PipelineRunFailureCode = (typeof PIPELINE_RUN_FAILURE_CODES)[number]

export interface PipelineRunRecord {
  readonly id: string
  readonly projectId: string
  readonly executionId: string
  readonly pipelineId: string
  readonly status: PipelineRunStatus
  /** Executions this run has used up. 0 until one takes it. */
  readonly attempt: number
  /** Absent unless a worker holds the run. */
  readonly execution?: RunExecution
  /** Until when a hand-back holds the run back from the next claim. */
  readonly availableAt?: Date
  readonly queuedAt: Date
  readonly startedAt?: Date
  readonly finishedAt?: Date
  /** Final step output in sequential V1. */
  readonly output?: DatasetVersionRef
  readonly error?: SixbFailure<PipelineRunFailureCode>
}

export interface PipelineStepRunRecord {
  readonly id: string
  readonly projectId: string
  readonly pipelineRunId: string
  readonly pipelineId: string
  readonly stepId: string
  readonly datasetId: string
  readonly mode: DatasetWriteMode
  readonly status: PipelineStepRunStatus
  readonly startedAt: Date
  /** When an execution last got as far as the step's commit. Before that, none can have landed. */
  readonly commitPreparedAt?: Date
  readonly finishedAt?: Date
  readonly inputs: readonly DatasetVersionRef[]
  readonly output?: DatasetVersionRef
  readonly rowsWritten?: number
  readonly error?: SixbFailure<PipelineRunFailureCode>
}

export interface QueuePipelineRunInput {
  readonly id: string
  readonly projectId: string
  readonly executionId: string
  readonly pipelineId: string
  readonly queuedAt?: Date
}

export type FinishPipelineRunInput =
  | {
      readonly id: string
      readonly projectId: string
      readonly executionToken?: string
      readonly status: "succeeded"
      readonly finishedAt?: Date
      readonly output?: DatasetVersionRef
    }
  | {
      readonly id: string
      readonly projectId: string
      readonly executionToken?: string
      readonly status: "failed"
      readonly finishedAt?: Date
      readonly error: SixbFailure<PipelineRunFailureCode>
    }
  | {
      readonly id: string
      readonly projectId: string
      readonly executionToken?: string
      readonly status: "cancelled"
      readonly finishedAt?: Date
      readonly error?: SixbFailure<PipelineRunFailureCode>
    }

export interface StartPipelineStepRunInput {
  readonly id: string
  readonly projectId: string
  readonly executionToken?: string
  readonly pipelineRunId: string
  readonly pipelineId: string
  readonly stepId: string
  readonly datasetId: string
  readonly mode: DatasetWriteMode
  readonly startedAt?: Date
  readonly inputs: readonly DatasetVersionRef[]
}

/** What a step writes just before its lake commit. */
export interface PreparePipelineStepCommitInput {
  readonly id: string
  readonly projectId: string
  readonly executionToken: string
}

export type FinishPipelineStepRunInput =
  | {
      readonly id: string
      readonly projectId: string
      readonly executionToken?: string
      readonly status: "succeeded"
      readonly finishedAt?: Date
      readonly output: DatasetVersionRef
      readonly rowsWritten?: number
    }
  | {
      readonly id: string
      readonly projectId: string
      readonly executionToken?: string
      readonly status: "failed" | "cancelled"
      readonly finishedAt?: Date
      readonly rowsWritten?: number
      readonly error?: SixbFailure<PipelineRunFailureCode>
    }

export interface ListPipelineRunsInput {
  readonly projectId: string
  readonly pipelineId?: string
  readonly pipelineIds?: readonly string[]
  readonly statuses?: readonly PipelineRunStatus[]
  readonly startedAfter?: Date
  readonly startedBefore?: Date
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

/** The runs a listing with the same filters returns, the newest `limit` of them. */
export type ListPipelineRunSpansInput = Omit<ListPipelineRunsInput, "offset" | "order">

export interface ListPipelineRunsResult {
  readonly runs: readonly PipelineRunRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface ListLatestPipelineRunsInput {
  readonly projectId: string
  readonly pipelineIds: readonly string[]
  /** A status that never counts as the latest run. */
  readonly excludedStatus?: PipelineRunStatus
}

export interface ListLatestPipelineRunsResult {
  readonly runs: readonly PipelineRunRecord[]
}

export interface ListPipelineStepRunsInput {
  readonly projectId: string
  readonly pipelineRunId?: string
  /** The steps of these runs, in one read. Empty matches nothing. */
  readonly pipelineRunIds?: readonly string[]
  readonly pipelineId?: string
  readonly stepId?: string
  readonly datasetId?: string
  readonly statuses?: readonly PipelineStepRunStatus[]
  readonly startedAfter?: Date
  readonly startedBefore?: Date
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

export interface ListPipelineStepRunsResult {
  readonly steps: readonly PipelineStepRunRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface PipelineRunStorage {
  /** The requests that joined a run instead of queueing their own, by the run id each asked for. */
  readonly joins: RunJoinStorage

  queue(input: QueuePipelineRunInput): Promise<PipelineRunRecord>
  /**
   * Takes the oldest run a worker can start or resume, or returns null when none is ready. One run
   * of a Pipeline runs at a time: two at once would commit to one output, and the second to commit
   * would fail, even when it alone read the newest inputs.
   */
  claimNext(input: ClaimNextRunInput): Promise<TakenRun<PipelineRunRecord> | null>
  /** Extends the lease by `RUN_LEASE_MS`. False once the token no longer holds a running run. */
  renew(input: RenewRunInput): Promise<boolean>
  /**
   * Lets the next claim take the run. False, and nothing changes, once the token no longer holds a
   * running run: the run ended, or another claim took it.
   */
  handBack(input: HandBackRunInput): Promise<boolean>
  listLost(input: ListLostRunsInput): Promise<readonly PipelineRunRecord[]>
  /**
   * Ends the run and its running steps in one transaction, at one time. Null when a claim took the run since
   * `listLost` returned it.
   */
  cancelLost(input: CancelLostRunInput): Promise<PipelineRunRecord | null>
  /**
   * Ends the run and its running steps, at one time. A run whose step prepared its commit is
   * `saving`: a cancel ends the run before that, or once the step is recorded.
   */
  cancel(input: CancelRunInput): Promise<CancelRunResult<PipelineRunRecord>>
  finish(input: FinishPipelineRunInput): Promise<PipelineRunRecord>
  /**
   * Starting a step an earlier execution left running starts it over on the inputs given. It keeps
   * the time it first started, the earliest its output can have landed.
   */
  startStep(input: StartPipelineStepRunInput): Promise<PipelineStepRunRecord>
  /** Refused once the run was cancelled, so what a cancelled step wrote never reaches the lake. */
  prepareStepCommit(input: PreparePipelineStepCommitInput): Promise<PipelineStepRunRecord>
  finishStep(input: FinishPipelineStepRunInput): Promise<PipelineStepRunRecord>
  getById(params: { projectId: string; id: string }): Promise<PipelineRunRecord | null>
  list(input: ListPipelineRunsInput): Promise<ListPipelineRunsResult>
  /** When each of the same runs ran and how it ended, the newest first: enough to draw them. */
  listSpans(input: ListPipelineRunSpansInput): Promise<readonly RunSpan[]>
  listLatestByPipelineIds(input: ListLatestPipelineRunsInput): Promise<ListLatestPipelineRunsResult>
  listSteps(input: ListPipelineStepRunsInput): Promise<ListPipelineStepRunsResult>

  /**
   * The oldest run of this Pipeline that has not started. In a transaction, it also holds the
   * Pipeline until the transaction ends: requests that join a run are admitted one at a time per
   * Pipeline, so two cannot each find none and queue two. A store that runs one write transaction
   * at a time has nothing to hold.
   */
  oldestQueued(input: OldestQueuedPipelineRunInput): Promise<PipelineRunRecord | null>
  /**
   * In a transaction, holds a run id until the transaction ends: requests for one run id are
   * admitted one at a time, so a repeat finds the run or the join the first one recorded.
   */
  lockRunId(params: { projectId: string; id: string }): Promise<void>
  /** What a run id names: its run, or the join a request recorded under it. */
  getRequested(params: { projectId: string; id: string }): Promise<RequestedRun<PipelineRunRecord>>
}

export interface OldestQueuedPipelineRunInput {
  readonly projectId: string
  readonly pipelineId: string
  /** Leaves out the runs queued by this: the sweeper ends them, so no claim ever starts one. */
  readonly queuedAfter: Date
}
