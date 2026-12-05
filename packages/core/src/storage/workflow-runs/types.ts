import type { AgentMessagePart } from "../../agents/message"
import type { SixbErrorCode, SixbFailure } from "../../errors/types"
import type { JsonValue } from "../../json"
import type { WorkflowIOSnapshot } from "../../workflows/types"
import type { AgentExecutionStatus, AgentRunFailureCode, AgentRunFinishReason } from "../agents"
import type {
  ClaimRunInput,
  ConfirmRunExecutionInput,
  ListLostRunsInput,
  ReleaseRunExecutionInput,
  RunClaim,
  RunExecution,
} from "../run-claim"

export type { WorkflowIOSnapshot } from "../../workflows/types"

export type WorkflowRunStatus =
  | "queued"
  | "running"
  | "waiting"
  | "succeeded"
  | "failed"
  | "cancelled"
export type WorkflowNodeRunStatus = Exclude<WorkflowRunStatus, "queued">
export type WorkflowNodeRunType = "step" | "action" | "intervention" | "agent"

/** What a waiting run waits for. */
export const WORKFLOW_WAIT_REASONS = ["intervention", "agent"] as const

export type WorkflowWaitReason = (typeof WORKFLOW_WAIT_REASONS)[number]

/**
 * Why a run waits, on which node, and when it is due. Whatever makes it due sets `wakeAt` in the
 * transaction that does so, so a run whose resume job is lost is still found and woken.
 */
export interface WorkflowRunWait {
  /**
   * A reason this version knows, or one a newer version recorded, kept as written: this version
   * leaves a run waiting for it alone (`isKnownWaitReason`).
   */
  readonly reason: WorkflowWaitReason | (string & {})
  /** The node run the run waits on, which its resume picks up. */
  readonly nodeRunId: string
  /** When the run is due. Absent until something wakes it: an answered review, an agent step. */
  readonly wakeAt?: Date
}

/** Error codes a workflow or workflow-node run can persist and expose. */
export const WORKFLOW_RUN_FAILURE_CODES = [
  "internal.unexpected",
  "runtime.cancelled",
  "workflow.node_failed",
  "ai.usage_limit_exceeded",
  "ai.usage_limit_unavailable",
] as const satisfies readonly [SixbErrorCode, ...SixbErrorCode[]]

export type WorkflowRunFailureCode = (typeof WORKFLOW_RUN_FAILURE_CODES)[number]

export type WorkflowRunExecution = RunExecution

export type WorkflowAgentNodeRunStatus = AgentExecutionStatus

export type WorkflowAgentNodeRunExecution = RunExecution

/** Execution details for an agent workflow node. The generic node run owns business IO. */
export interface WorkflowAgentNodeRunRecord {
  readonly projectId: string
  readonly nodeRunId: string
  readonly executionId: string
  /** Stable managed actor for the workflow + Agent step, not the step definition id. */
  readonly actorId: string
  readonly status: WorkflowAgentNodeRunStatus
  readonly prompt: string
  readonly modelId?: string
  readonly finishReason?: AgentRunFinishReason
  readonly trace?: readonly AgentMessagePart[]
  readonly diagnostics?: readonly JsonValue[]
  readonly error?: SixbFailure<AgentRunFailureCode>
  readonly attempt: number
  readonly execution?: WorkflowAgentNodeRunExecution
  readonly createdAt: Date
  readonly startedAt?: Date
  readonly completedAt?: Date
}

export interface CreateWorkflowAgentNodeRunInput {
  readonly projectId: string
  readonly nodeRunId: string
  readonly executionId: string
  readonly actorId: string
  readonly prompt: string
  readonly createdAt?: Date
}

export interface StartWorkflowAgentNodeRunInput {
  readonly projectId: string
  readonly nodeRunId: string
  readonly modelId?: string
  readonly execution: WorkflowAgentNodeRunExecution
  readonly startedAt?: Date
}

export interface ReclaimWorkflowAgentNodeRunInput {
  readonly projectId: string
  readonly nodeRunId: string
  readonly execution: WorkflowAgentNodeRunExecution
}

export interface ConfirmWorkflowAgentNodeRunExecutionOwnershipInput {
  readonly projectId: string
  readonly nodeRunId: string
  readonly executionToken: string
  readonly queueLeaseExpiresAt: Date
}

interface FinishWorkflowAgentNodeRunBaseInput {
  readonly projectId: string
  readonly nodeRunId: string
  readonly executionToken: string
  readonly modelId?: string
  readonly finishReason?: AgentRunFinishReason
  readonly trace?: readonly AgentMessagePart[]
  readonly diagnostics?: readonly JsonValue[]
  readonly completedAt?: Date
}

export type FinishWorkflowAgentNodeRunInput =
  | (FinishWorkflowAgentNodeRunBaseInput & {
      readonly status: "succeeded"
    })
  | (FinishWorkflowAgentNodeRunBaseInput & {
      readonly status: "failed" | "cancelled"
      readonly error?: SixbFailure<AgentRunFailureCode>
    })

export interface CancelWorkflowAgentNodeRunInput {
  readonly projectId: string
  readonly nodeRunId: string
  readonly error?: SixbFailure<AgentRunFailureCode>
  readonly completedAt?: Date
}

export interface ListWorkflowAgentNodeRunsInput {
  readonly projectId: string
  readonly actorId?: string
  readonly statuses?: readonly WorkflowAgentNodeRunStatus[]
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

export interface ListWorkflowAgentNodeRunsResult {
  readonly runs: readonly WorkflowAgentNodeRunRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface WorkflowRunRecord {
  readonly id: string
  readonly projectId: string
  readonly executionId: string
  readonly workflowId: string
  readonly status: WorkflowRunStatus
  readonly input: WorkflowIOSnapshot
  readonly output?: WorkflowIOSnapshot
  readonly queuedAt?: Date
  readonly startedAt: Date
  readonly finishedAt?: Date
  readonly error?: SixbFailure<WorkflowRunFailureCode>
  /** Executions this stretch of the run has used up: a resume from `waiting` starts over at 1. */
  readonly attempt: number
  readonly execution?: WorkflowRunExecution
  /** Set while the run is `waiting`. A run parked by an older version may have none. */
  readonly wait?: WorkflowRunWait
}

export interface WorkflowNodeRunRecord {
  readonly id: string
  readonly projectId: string
  readonly workflowRunId: string
  readonly workflowId: string
  readonly nodeIndex: number
  readonly nodeType: WorkflowNodeRunType
  readonly nodeId: string
  readonly nodeKey: string
  readonly status: WorkflowNodeRunStatus
  readonly input: WorkflowIOSnapshot
  readonly startedAt: Date
  readonly finishedAt?: Date
  readonly output?: WorkflowIOSnapshot
  readonly error?: SixbFailure<WorkflowRunFailureCode>
}

export interface QueueWorkflowRunInput {
  readonly id: string
  readonly projectId: string
  readonly executionId: string
  readonly workflowId: string
  readonly input: WorkflowIOSnapshot
  readonly queuedAt?: Date
}

export type ConfirmWorkflowRunExecutionOwnershipInput = ConfirmRunExecutionInput

/**
 * Parks a running run on one of its running nodes. Both become `waiting` in one transaction, which
 * locks the node, then the run, as every writer of both does. A wake that landed for this node
 * while the run was running is kept: the run is then due at the earlier of the two.
 */
export interface ParkWorkflowRunInput {
  readonly id: string
  readonly projectId: string
  readonly nodeRunId: string
  readonly reason: WorkflowWaitReason
  /** For a wait that ends at a known time. Otherwise whatever ends the wait sets it. */
  readonly wakeAt?: Date
  readonly waitingAt?: Date
  readonly executionToken?: string
}

export interface ParkedWorkflowRun {
  readonly run: WorkflowRunRecord
  readonly node: WorkflowNodeRunRecord
}

/**
 * Makes a run waiting on `nodeRunId` due at `wakeAt`, which defaults to now. A wake only ever moves
 * the time earlier, so however many wake a run, the earliest counts. A run still running, between
 * a resume and its next park, keeps the wake for when it parks on that node.
 */
export interface WakeWorkflowRunInput {
  readonly id: string
  readonly projectId: string
  readonly nodeRunId: string
  readonly wakeAt?: Date
}

export interface WokenWorkflowRun {
  readonly run: WorkflowRunRecord
  /** Whether this wake brought the run's wake time forward: only then is a resume to ask for. */
  readonly earlier: boolean
}

/**
 * Ends an active run `cancelled` with its running and waiting nodes. It needs no token: ending the
 * run is the fence, which the execution holding it finds at its next write. It locks the nodes
 * before the run, as every writer of both does.
 */
export interface CancelWorkflowRunInput {
  readonly id: string
  readonly projectId: string
  readonly cancelledAt?: Date
  readonly error?: SixbFailure<WorkflowRunFailureCode>
  /**
   * The active nodes whose waits the caller ended first, in its transaction. A cancel that finds
   * any other node active, one that started or parked since, refuses with a retryable
   * `StorageTransactionError`: the caller cancels again, so no wait outlives the run.
   */
  readonly nodeRunIds?: readonly string[]
}

export interface CancelledWorkflowRun {
  readonly run: WorkflowRunRecord
  /** The nodes the cancel ended, in node order. */
  readonly nodes: readonly WorkflowNodeRunRecord[]
}

export interface ResumeWorkflowRunInput {
  readonly id: string
  readonly projectId: string
  /** The node the resume picks up. A run that no longer waits on it is not resumed. */
  readonly nodeRunId?: string
  readonly resumedAt?: Date
  readonly execution?: WorkflowRunExecution
}

/**
 * What a resume found. `resumed` hands it the run, now `running`. `held` means another delivery
 * resumed it first and still holds it. `settled` means the run no longer waits on that node.
 */
export type ResumedWorkflowRun =
  | { readonly outcome: "resumed"; readonly run: WorkflowRunRecord }
  | { readonly outcome: "held"; readonly run: WorkflowRunRecord; readonly ownedUntil: Date }
  | { readonly outcome: "settled"; readonly run: WorkflowRunRecord }

/** What the recovery pass asks for: waiting runs due by `dueBy`, earliest first. */
export interface ListDueWorkflowRunsInput {
  readonly projectId: string
  readonly dueBy: Date
  readonly limit: number
}

export type FinishWorkflowRunInput =
  | {
      readonly id: string
      readonly projectId: string
      readonly status: "succeeded"
      readonly output: WorkflowIOSnapshot
      readonly finishedAt?: Date
      readonly executionToken?: string
    }
  | {
      readonly id: string
      readonly projectId: string
      readonly status: "failed" | "cancelled"
      readonly finishedAt?: Date
      readonly error?: SixbFailure<WorkflowRunFailureCode>
      readonly executionToken?: string
    }

export interface StartWorkflowNodeRunInput {
  readonly id: string
  readonly projectId: string
  readonly workflowRunId: string
  readonly workflowId: string
  readonly nodeIndex: number
  readonly nodeType: WorkflowNodeRunType
  readonly nodeId: string
  readonly nodeKey: string
  readonly input: WorkflowIOSnapshot
  readonly startedAt?: Date
  readonly executionToken?: string
}

export type FinishWorkflowNodeRunInput =
  | {
      readonly id: string
      readonly projectId: string
      readonly status: "succeeded"
      readonly finishedAt?: Date
      readonly output?: WorkflowIOSnapshot
      readonly executionToken?: string
    }
  | {
      readonly id: string
      readonly projectId: string
      readonly status: "failed" | "cancelled"
      readonly finishedAt?: Date
      readonly error?: SixbFailure<WorkflowRunFailureCode>
      readonly executionToken?: string
    }

export interface ListWorkflowRunsInput {
  readonly projectId: string
  readonly workflowId?: string
  readonly workflowIds?: readonly string[]
  readonly statuses?: readonly WorkflowRunStatus[]
  readonly startedAfter?: Date
  readonly startedBefore?: Date
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

export interface ListWorkflowRunsResult {
  readonly runs: readonly WorkflowRunRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface ListLatestWorkflowRunsInput {
  readonly projectId: string
  readonly workflowIds: readonly string[]
}

export interface ListLatestWorkflowRunsResult {
  readonly runs: readonly WorkflowRunRecord[]
}

/** The node runs of one run (`workflowRunId`) come in node order, others by start time. */
export interface ListWorkflowNodeRunsInput {
  readonly projectId: string
  readonly workflowRunId?: string
  readonly workflowId?: string
  readonly nodeType?: WorkflowNodeRunType
  readonly nodeId?: string
  readonly nodeKey?: string
  readonly statuses?: readonly WorkflowNodeRunStatus[]
  readonly startedAfter?: Date
  readonly startedBefore?: Date
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

export interface ListWorkflowNodeRunsResult {
  readonly nodes: readonly WorkflowNodeRunRecord[]
  readonly hasMore: boolean
  readonly total: number
}

export interface WorkflowRunStorage {
  readonly nodes: WorkflowNodeRunStorage
  readonly agentNodes: WorkflowAgentNodeRunStorage

  queue(input: QueueWorkflowRunInput): Promise<WorkflowRunRecord>
  /** Takes the run for one execution, or says why this delivery cannot. */
  startOrReclaim(input: ClaimRunInput): Promise<RunClaim<WorkflowRunRecord>>
  /** Projects a renewed queue lease onto the run. */
  confirmExecutionOwnership(
    input: ConfirmWorkflowRunExecutionOwnershipInput
  ): Promise<WorkflowRunRecord>
  /** Hands the run back. Does nothing once the token no longer holds a running run. */
  releaseExecution(input: ReleaseRunExecutionInput): Promise<void>
  listLost(input: ListLostRunsInput): Promise<readonly WorkflowRunRecord[]>
  /** Runs left waiting past their wake time: the ones whose resume job may have been lost. */
  listDue(input: ListDueWorkflowRunsInput): Promise<readonly WorkflowRunRecord[]>
  /** Parks the run on a running node, fenced by the execution's token. */
  park(input: ParkWorkflowRunInput): Promise<ParkedWorkflowRun>
  /**
   * Makes a waiting run due, or keeps the wake for a running one. Returns null, changing nothing,
   * when the run neither waits on that node nor runs.
   */
  wake(input: WakeWorkflowRunInput): Promise<WokenWorkflowRun | null>
  cancel(input: CancelWorkflowRunInput): Promise<CancelledWorkflowRun>
  /** Takes a waiting run back to `running` for the execution that resumes it. */
  resume(input: ResumeWorkflowRunInput): Promise<ResumedWorkflowRun>
  finish(input: FinishWorkflowRunInput): Promise<WorkflowRunRecord>
  getById(params: { projectId: string; id: string }): Promise<WorkflowRunRecord | null>
  /** The runs of these executions, in first-occurrence input order; a missing one is omitted. */
  getByExecutionIds(params: {
    readonly projectId: string
    readonly executionIds: readonly string[]
  }): Promise<readonly WorkflowRunRecord[]>
  list(input: ListWorkflowRunsInput): Promise<ListWorkflowRunsResult>
  listLatestByWorkflowIds(input: ListLatestWorkflowRunsInput): Promise<ListLatestWorkflowRunsResult>
}

export interface WorkflowAgentNodeRunStorage {
  create(input: CreateWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord>
  start(input: StartWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord>
  reclaim(input: ReclaimWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord>
  confirmExecutionOwnership(
    input: ConfirmWorkflowAgentNodeRunExecutionOwnershipInput
  ): Promise<WorkflowAgentNodeRunRecord>
  cancel(input: CancelWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord>
  finish(input: FinishWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord>
  getByNodeRunId(params: {
    projectId: string
    nodeRunId: string
  }): Promise<WorkflowAgentNodeRunRecord | null>
  list(input: ListWorkflowAgentNodeRunsInput): Promise<ListWorkflowAgentNodeRunsResult>
}

export interface WorkflowNodeRunStorage {
  start(input: StartWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord>
  finish(input: FinishWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord>
  getById(params: { projectId: string; id: string }): Promise<WorkflowNodeRunRecord | null>
  list(input: ListWorkflowNodeRunsInput): Promise<ListWorkflowNodeRunsResult>
}
