import type { AgentMessagePart } from "../../agents/message"
import type { SixbErrorCode, SixbFailure } from "../../errors/types"
import type { AuthorizablePrincipal } from "../../execution/types"
import type { JsonValue } from "../../json"
import type { WorkflowShape } from "../../workflows/shape"
import type { WorkflowIOSnapshot } from "../../workflows/types"
import type { ActionRunSimulation } from "../action-runs/types"
import type { AgentExecutionStatus, AgentRunFailureCode, AgentRunFinishReason } from "../agents"
import type { DurableExecutionSource } from "../executions/types"
import type {
  CancelLostRunInput,
  ClaimNextRunInput,
  HandBackRunInput,
  ListLostRunsInput,
  RenewRunInput,
  RunExecution,
  TakenRun,
} from "../run-claim"

export type {
  WorkflowContractShape,
  WorkflowDefinitionRef,
  WorkflowFieldShape,
  WorkflowNodeShape,
  WorkflowSchemaShape,
  WorkflowShape,
} from "../../workflows/shape"

import type { RunSpan } from "../run-listing"

export type { WorkflowIOSnapshot } from "../../workflows/types"

export type WorkflowRunStatus =
  "queued" | "running" | "waiting" | "succeeded" | "failed" | "cancelled"
/** A node whose condition was false is recorded `skipped`, finished as it is recorded. */
export type WorkflowNodeRunStatus = Exclude<WorkflowRunStatus, "queued"> | "skipped"
export type WorkflowNodeRunType =
  "step" | "action" | "agent" | "sleep" | "end" | "workflow" | "forEach"

/** What a waiting run waits for. */
export const WORKFLOW_WAIT_REASONS = ["agent", "sleep", "retry", "children"] as const

export type WorkflowWaitReason = (typeof WORKFLOW_WAIT_REASONS)[number]

/**
 * Why a run waits, on which node, and when it is due. Whatever makes it due sets `wakeAt` in the
 * transaction that does so, and a claim takes the run once that time has come.
 */
export interface WorkflowRunWait {
  /**
   * A reason this version knows, or one a newer version recorded, kept as written: this version
   * leaves a run waiting for it alone (`isKnownWaitReason`).
   */
  readonly reason: WorkflowWaitReason | (string & {})
  /** The node run the run waits on, which its resume picks up. */
  readonly nodeRunId: string
  /** When the run is due. Absent until something wakes it: an agent step that ended. */
  readonly wakeAt?: Date
}

/** Error codes a workflow or workflow-node run can persist and expose. */
export const WORKFLOW_RUN_FAILURE_CODES = [
  "internal.unexpected",
  "runtime.cancelled",
  "workflow.node_failed",
  "workflow.definition_changed",
  "workflow.step_timeout",
  "workflow.child_failed",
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
  /** Executions this node has used up. 0 until one takes it. */
  readonly attempt: number
  /** Absent unless a worker holds the node. */
  readonly execution?: WorkflowAgentNodeRunExecution
  /** Until when a hand-back holds the node back from the next claim. */
  readonly availableAt?: Date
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

export interface RenewWorkflowAgentNodeRunInput {
  readonly projectId: string
  readonly nodeRunId: string
  readonly executionToken: string
}

export interface HandBackWorkflowAgentNodeRunInput extends RenewWorkflowAgentNodeRunInput {
  /** False hands the node back as if this execution had not happened, as a deploy's stop does. */
  readonly spentAttempt: boolean
  /** How long the node waits before a claim may take it again. Defaults to 0. */
  readonly retryAfterMs?: number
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

/**
 * What a run's request decided, on a branch, for the writebacks of the actions its steps request,
 * by step key: an action step's decision, or a child step's own, for its child runs. Part of the
 * request, as its input is.
 */
export interface WorkflowRunSimulation {
  readonly [stepKey: string]: ActionRunSimulation | WorkflowRunSimulation
}

export interface WorkflowRunRecord {
  readonly id: string
  readonly projectId: string
  readonly executionId: string
  readonly workflowId: string
  readonly status: WorkflowRunStatus
  readonly input: WorkflowIOSnapshot
  /**
   * What its request decided for its steps' writebacks, when it decided. A run with one is its
   * requester's alone: no other request joins it.
   */
  readonly simulate?: WorkflowRunSimulation
  readonly output?: WorkflowIOSnapshot
  readonly queuedAt?: Date
  readonly startedAt: Date
  readonly finishedAt?: Date
  readonly error?: SixbFailure<WorkflowRunFailureCode>
  /** Executions this stretch of the run has used up: a resume from `waiting` starts over at 1. */
  readonly attempt: number
  readonly execution?: WorkflowRunExecution
  /** Until when a hand-back holds the run back from the next claim. */
  readonly availableAt?: Date
  /** Set while the run is `waiting`. A run parked by an older version may have none. */
  readonly wait?: WorkflowRunWait
  /**
   * The hash of the workflow's shape this run last ran on, in `definitions`: recorded when a
   * worker starts the run, and again on every resume or recovery that checked the run still fits
   * it. Absent for a run an older version started and nothing resumed since: its shape is unknown,
   * and only its node runs say what it did.
   */
  readonly definitionHash?: string
  /** The last node the run started, by index: the one it runs or waits on while it is active. */
  readonly currentNodeIndex?: number
  /**
   * The key the run shares a concurrency limit under, with the other runs of its workflow,
   * computed when it was requested: empty for a workflow-wide limit. Absent when its workflow had
   * no limit then.
   */
  readonly concurrencyKey?: string
  /** For a run a workflow node started: the run that waits on it. Its requester is the parent's. */
  readonly parentRunId?: string
  /**
   * The node of `parentRunId` that started it, and that its end wakes. Absent once a retry of its
   * parent replaced it: the child the retry started for its item counts for the node instead.
   */
  readonly parentNodeRunId?: string
  /** Its item's place among a `.forEach()` node's children, from 0. */
  readonly itemIndex?: number
  /**
   * For a `.forEach()` child: how many children of its parent node may be in progress at once,
   * decided when the node started them.
   */
  readonly siblingLimit?: number
  /**
   * For a `.forEach()` child: when its node gave it one of its `siblingLimit` slots. Until then it
   * cannot start, and holds no place in its key's line. Its node admits children in item order,
   * the next ones each time one ends.
   */
  readonly admittedAt?: Date
}

/** How many of a node's earlier errors its record keeps: the most recent ones. */
export const WORKFLOW_NODE_EARLIER_ERRORS_LIMIT = 10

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
  /**
   * The latest failed attempt's error, until the node succeeds: it stays while the next attempt
   * runs.
   */
  readonly error?: SixbFailure<WorkflowRunFailureCode>
  /** The attempt the node is on, from 1. A worker that stops mid-attempt does not count one. */
  readonly attempt: number
  /**
   * The errors of the attempts before the latest, oldest first: at most
   * `WORKFLOW_NODE_EARLIER_ERRORS_LIMIT`, the most recent ones. Absent when there were none.
   */
  readonly earlierErrors?: readonly SixbFailure<WorkflowRunFailureCode>[]
  /**
   * For a node a retry of its run restarted: the attempt it restarted on. A step's retry policy
   * counts its attempts from there, so each retry of the run gets them all again.
   */
  readonly restartAttempt?: number
  /**
   * Set by a retry of the run on the node it restarts at, until a worker restarts it: the one
   * mark that a failed node is to run again. A failed node without it ends its run.
   */
  readonly restartRequestedAt?: Date
}

export interface QueueWorkflowRunInput {
  readonly id: string
  readonly projectId: string
  readonly executionId: string
  readonly workflowId: string
  readonly input: WorkflowIOSnapshot
  readonly simulate?: WorkflowRunSimulation
  /**
   * Defaults to now or, for a run with a key, to a millisecond after the last run its key has
   * queued if that is later. The runs of a key start in this order, so they start as they were
   * queued, whichever processes queued them.
   */
  readonly queuedAt?: Date
  readonly concurrencyKey?: string
}

/** Top-level runs of one project, queued together, in the order given. */
export interface QueueWorkflowRunsInput {
  readonly projectId: string
  readonly runs: readonly Omit<QueueWorkflowRunInput, "projectId">[]
}

/** `claimNext` for workflow runs, with what the claiming worker knows of the workflows it runs. */
export interface ClaimNextWorkflowRunInput extends ClaimNextRunInput {
  /**
   * The shape hash of every workflow the claiming worker defines, by workflow id. A run it starts
   * records its workflow's; one it takes back records it once checked (`recordDefinition`). A run
   * of any other workflow is left as it is, for a worker that defines it: the workflow was removed,
   * or is newer than this worker.
   */
  readonly definitionHashes: ReadonlyMap<string, string>
  /**
   * How many runs of each workflow may be in progress per concurrency key, by workflow id. A queued
   * run with a key starts only while fewer than that many runs of its key are running or waiting,
   * or queued before it; otherwise it stays queued, and the run that ends makes room for it.
   * Without it, nothing waits.
   */
  readonly concurrencyLimits?: ReadonlyMap<string, number>
}

export interface ListLostWorkflowRunsInput extends ListLostRunsInput {
  /**
   * Each workflow's concurrency limit, by id. A key's next run has room while fewer runs of its key
   * are in progress. A workflow left out counts as limit 1: its key's next run is looked at once
   * nothing of its key is in progress.
   */
  readonly concurrencyLimits?: ReadonlyMap<string, number>
}

/** `cancelLost` of a workflow run, which judges a queued run with a key as `listLost` does. */
export interface CancelLostWorkflowRunInput extends CancelLostRunInput {
  readonly concurrencyLimits?: ReadonlyMap<string, number>
}

/** A run the runs pass looks at, as `listLost` lists it. */
export interface LostWorkflowRunRecord extends WorkflowRunRecord {
  /**
   * For a queued run with a key: since when its key has had room for it, the latest of when it was
   * queued and when the last run of its key ended. It is lost, and stale, counting from then.
   */
  readonly roomSince?: Date
}

/** The runs of one workflow that share a concurrency key. */
export interface WorkflowConcurrencyKeyInput {
  readonly projectId: string
  readonly workflowId: string
  readonly concurrencyKey: string
}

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

/**
 * Takes a failed run back to `queued`, to restart at `nodeIndex`, and marks the node there, when it
 * has started, to restart (`restartRequestedAt`): it keeps its id, its input, its requester and
 * its node runs, and waits for a worker and for its concurrency key as a new request
 * would, behind the runs queued before it. A child goes back only while its parent still waits on
 * its node, which then waits for it again. A run with children still active is refused: what its
 * failure stopped is still stopping.
 */
export interface RetryWorkflowRunInput {
  readonly id: string
  readonly projectId: string
  /** The node it restarts at: the one that failed, or the next one when it failed before it. */
  readonly nodeIndex: number
  readonly retriedAt?: Date
}

export interface ResumeWorkflowRunInput {
  readonly id: string
  readonly projectId: string
  /**
   * The node the resume picks up. A run that no longer waits on it is not resumed. The node is
   * locked before the run, as every writer of both does, so the caller may move it on in the same
   * transaction.
   */
  readonly nodeRunId?: string
  readonly resumedAt?: Date
  readonly execution?: WorkflowRunExecution
  /** The shape the run was checked against before it resumed. Kept as it was when absent. */
  readonly definitionHash?: string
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
  /**
   * `skipped` records a node whose condition was false: finished when it starts, with no output.
   * Defaults to `running`.
   */
  readonly status?: "running" | "skipped"
  readonly startedAt?: Date
  readonly executionToken?: string
}

/**
 * Records that a running node's attempt failed and that the node tries again: the node stays
 * running, on the next attempt, and `error` becomes its error. The error it had, if any, moves to
 * its earlier errors.
 */
export interface RetryWorkflowNodeRunInput {
  readonly id: string
  readonly projectId: string
  readonly error: SixbFailure<WorkflowRunFailureCode>
  readonly executionToken?: string
}

/**
 * Restarts the node a retry of its run picks up, failed or cancelled, and asked to restart
 * (`restartRequestedAt`), which it clears: it runs again from `input`,
 * on its next attempt, which becomes its `restartAttempt`. Its error stays until it succeeds, as
 * between two attempts. Fenced by the execution holding the run.
 */
export interface RestartWorkflowNodeRunInput {
  readonly id: string
  readonly projectId: string
  readonly input: WorkflowIOSnapshot
  readonly startedAt?: Date
  readonly executionToken?: string
}

/** Takes a node its run waited on back to running, for the execution that resumed the run. */
export interface ResumeWorkflowNodeRunInput {
  readonly id: string
  readonly projectId: string
  readonly executionToken?: string
}

/** A node that finishes keeps its earlier errors, and the error it had joins them. */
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
  /** The children of this run, or with `null`, only runs no workflow node started. */
  readonly parentRunId?: string | null
  /** The children one node started, in item order. */
  readonly parentNodeRunId?: string
  readonly workflowId?: string
  readonly workflowIds?: readonly string[]
  /** Runs of any workflow but these: those of workflows a deploy removed, given the ones deployed. */
  readonly excludeWorkflowIds?: readonly string[]
  readonly statuses?: readonly WorkflowRunStatus[]
  readonly startedAfter?: Date
  readonly startedBefore?: Date
  readonly limit?: number
  readonly offset?: number
  readonly order?: "asc" | "desc"
}

/** The runs a listing with the same filters returns, the newest `limit` of them. */
export type ListWorkflowRunSpansInput = Omit<ListWorkflowRunsInput, "offset" | "order">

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

/** Records the shape a run taken back after a crash runs on, once it was checked against it. */
export interface RecordWorkflowRunDefinitionInput {
  readonly projectId: string
  readonly id: string
  readonly executionToken: string
  readonly definitionHash: string
}

/** One shape of a workflow, as a worker that ran it registered it. */
export interface WorkflowDefinitionRecord {
  readonly projectId: string
  readonly hash: string
  readonly workflowId: string
  readonly shape: WorkflowShape
  /** When a worker first registered it: a rolling deploy orders releases by this. */
  readonly registeredAt: Date
  /**
   * When a worker last registered it: a rolling deploy's window runs from this, so a shape
   * deployed again after a rollback gets its window again.
   */
  readonly lastRegisteredAt: Date
}

export interface RegisterWorkflowDefinitionsInput {
  readonly projectId: string
  readonly definitions: readonly {
    readonly workflowId: string
    readonly hash: string
    readonly shape: WorkflowShape
  }[]
  readonly registeredAt?: Date
}

/** The shapes runs record by hash. A shape, once registered, never changes. */
export interface WorkflowDefinitionStorage {
  /**
   * Records the shapes not registered yet. One already there keeps its shape and `registeredAt`,
   * and takes `registeredAt` as its `lastRegisteredAt` when that is later.
   */
  register(input: RegisterWorkflowDefinitionsInput): Promise<void>
  get(params: {
    readonly projectId: string
    readonly hash: string
  }): Promise<WorkflowDefinitionRecord | null>
}

/**
 * A request that joined a queued run of its key (`.concurrency({ join: true })`). Its own run id
 * answers with that run from then on, so a trigger replayed, or a request retried with the same
 * run id, gets the run it joined back instead of starting another one. It records who asked and
 * through what, as the request's own execution would have.
 */
export interface WorkflowRunJoinRecord {
  readonly projectId: string
  /** The run id the request asked for. No run has it. */
  readonly runId: string
  readonly workflowId: string
  /** The run it joined. */
  readonly joinedRunId: string
  /** The request's input, as a run would have stored it: a repeat must ask for the same. */
  readonly input: WorkflowIOSnapshot
  readonly requestedBy?: AuthorizablePrincipal
  readonly source: DurableExecutionSource
  readonly correlationId: string
  readonly joinedAt: Date
}

export type RecordWorkflowRunJoinInput = Omit<WorkflowRunJoinRecord, "joinedAt"> & {
  readonly joinedAt?: Date
}

/** The joins requests made, by the run id each asked for. */
export interface WorkflowRunJoinStorage {
  /** Fails with `WorkflowRunError` when a join is already recorded under that run id. */
  record(input: RecordWorkflowRunJoinInput): Promise<WorkflowRunJoinRecord>
  get(params: {
    readonly projectId: string
    readonly runId: string
  }): Promise<WorkflowRunJoinRecord | null>
}

/** One run a workflow node starts, as `children.queue` takes it. */
export interface QueueWorkflowChildRunInput {
  readonly id: string
  readonly executionId: string
  readonly workflowId: string
  readonly input: WorkflowIOSnapshot
  /** Its parent's decision for the node that starts it. */
  readonly simulate?: WorkflowRunSimulation
  readonly concurrencyKey?: string
  readonly itemIndex?: number
  /**
   * A child of the same node, ended, that this one replaces, for a node a retry of its parent
   * restarted: it leaves the node in the transaction that queues this one. One a retry of its own
   * took up again is not replaced: the batch is refused, whole, with
   * `WorkflowReplacedChildRetriedError` naming it.
   */
  readonly replaces?: string
}

export interface QueueWorkflowChildRunsInput {
  readonly projectId: string
  readonly parentRunId: string
  readonly parentNodeRunId: string
  /** The parent's execution: a parent no longer running under it queues nothing. */
  readonly executionToken: string
  readonly siblingLimit?: number
  readonly queuedAt?: Date
  readonly runs: readonly QueueWorkflowChildRunInput[]
}

/** A node's children by status, and in all. */
export interface WorkflowChildRunCounts {
  readonly total: number
  readonly queued: number
  readonly running: number
  readonly waiting: number
  readonly succeeded: number
  readonly failed: number
  readonly cancelled: number
}

export interface CancelQueuedWorkflowChildRunsInput {
  readonly projectId: string
  readonly parentRunId: string
  readonly limit: number
  readonly cancelledAt?: Date
  readonly error?: SixbFailure<WorkflowRunFailureCode>
}

/**
 * The runs workflow nodes start, linked to their parent by `parentRunId` and `parentNodeRunId`.
 * The transaction that ends a child, finished or cancelled, decides under its node's lock, at any
 * isolation: it admits the node's next queued children while its parent is active, as many as the
 * child's end makes room for, and, when it was the node's last active child, makes the parent due.
 * A parent never waits on children that have all ended, and a node never has more than its limit
 * admitted.
 */
export interface WorkflowChildRunStorage {
  /**
   * Queues children for a running parent, in one transaction: a parent that no longer runs under
   * `executionToken` (cancelled, or taken over) queues none. With `siblingLimit`, it admits as
   * many as the node has room for, at `queuedAt`. Their executions must exist. Fails with
   * `WorkflowRunError` when a run of one of these ids exists.
   */
  queue(input: QueueWorkflowChildRunsInput): Promise<readonly WorkflowRunRecord[]>
  /** A node's children by status, from an index, without reading their payloads. */
  count(params: {
    readonly projectId: string
    readonly parentNodeRunId: string
  }): Promise<WorkflowChildRunCounts>
  /**
   * The children of a node admitted at `admittedAt` and still queued: the ones a batch queued, or
   * a child's end, admitted.
   */
  admitted(params: {
    readonly projectId: string
    readonly parentNodeRunId: string
    readonly admittedAt: Date
  }): Promise<readonly WorkflowRunRecord[]>
  /** Ends queued children of a run `cancelled`, at most `limit` at once, oldest first. */
  cancelQueued(input: CancelQueuedWorkflowChildRunsInput): Promise<readonly WorkflowRunRecord[]>
  /** Children still active whose parent has ended: what a cancel left to finish. */
  listOrphaned(params: {
    readonly projectId: string
    readonly limit: number
  }): Promise<readonly WorkflowRunRecord[]>
}

export interface WorkflowRunStorage {
  readonly nodes: WorkflowNodeRunStorage
  readonly children: WorkflowChildRunStorage
  readonly agentNodes: WorkflowAgentNodeRunStorage
  readonly definitions: WorkflowDefinitionStorage
  readonly joins: WorkflowRunJoinStorage

  queue(input: QueueWorkflowRunInput): Promise<WorkflowRunRecord>
  /**
   * Queues several runs of one project as `queue` queues each, in one write: none when one fails.
   * Their executions must exist. Fails with `WorkflowRunError` when a run of one of these ids
   * exists. Optional, with `findRequested`: without them, admission queues one run at a time.
   */
  queueMany?(input: QueueWorkflowRunsInput): Promise<readonly WorkflowRunRecord[]>
  /**
   * The ids among `ids` that a run or a recorded join already names, in one read: those
   * `getRequested` would answer for.
   */
  findRequested?(params: {
    readonly projectId: string
    readonly ids: readonly string[]
  }): Promise<ReadonlySet<string>>
  /**
   * Takes the oldest run of the project that is ready, on the store's clock, of a workflow the
   * worker defines: a queued run its parent and its concurrency key let start, a running one whose
   * lease ended, or a waiting one that is due (`wait.wakeAt`), which it takes as it waits, for its
   * resume to check what woke it. The claim holds it for `RUN_LEASE_MS`. A hand-back
   * (`availableAt`) holds a run back until its time. Concurrent claims take different runs.
   */
  claimNext(input: ClaimNextWorkflowRunInput): Promise<TakenRun<WorkflowRunRecord> | null>
  /** Extends the lease by `RUN_LEASE_MS` from now. False once the token no longer holds the run. */
  renew(input: RenewRunInput): Promise<boolean>
  /**
   * Ends the lease now, so the next claim takes the run, running or waiting, after `retryAfterMs`.
   * False once it is not the token's.
   */
  handBack(input: HandBackRunInput): Promise<boolean>
  /**
   * `ListLostRuns`, with one rule of its own: a queued run with a concurrency key is lost only
   * when it is the oldest queued run of its key, fewer runs of its key than its workflow's limit
   * are running or waiting, and that has been so since before `queuedBefore` (`roomSince`). A run
   * held behind others is not lost, however long it waits: the run that ends makes room for it.
   */
  listLost(input: ListLostWorkflowRunsInput): Promise<readonly LostWorkflowRunRecord[]>
  /**
   * Ends the run and its active nodes in one transaction, at one time, only while `listLost` would
   * still list it: null when a claim took it since. Its children are the caller's.
   */
  cancelLost(input: CancelLostWorkflowRunInput): Promise<WorkflowRunRecord | null>
  /** Runs left waiting past their wake time: the runs pass ends those due for a week. */
  listDue(input: ListDueWorkflowRunsInput): Promise<readonly WorkflowRunRecord[]>
  /** Parks the run on a running node, fenced by the execution's token. */
  park(input: ParkWorkflowRunInput): Promise<ParkedWorkflowRun>
  /**
   * Makes a waiting run due, or keeps the wake for a running one. Returns null, changing nothing,
   * when the run neither waits on that node nor runs.
   */
  wake(input: WakeWorkflowRunInput): Promise<WokenWorkflowRun | null>
  cancel(input: CancelWorkflowRunInput): Promise<CancelledWorkflowRun>
  /** Fails with `WorkflowRunError` when the run cannot go back (see `RetryWorkflowRunInput`). */
  retry(input: RetryWorkflowRunInput): Promise<WorkflowRunRecord>
  /** Fenced by the execution's token, like every write to a running run. */
  recordDefinition(input: RecordWorkflowRunDefinitionInput): Promise<WorkflowRunRecord>
  /** Takes a waiting run back to `running` for the execution that resumes it. */
  resume(input: ResumeWorkflowRunInput): Promise<ResumedWorkflowRun>
  /**
   * The queued run of a key that starts next, oldest requested first: the one a request joins. In a transaction it locks the key first, until the
   * transaction ends, as a claim of a run of that key does: two requests that both find nothing
   * cannot both queue a run, and a run cannot start between a request joining it and its commit.
   *
   * With `joinable`, only a run no other run started, that has started nothing yet, and that a
   * claim may still start: a child's parent cancels it with its other queued children, a retried
   * run is queued again with the nodes it ran, and a run lost for `STALE_RUN_AFTER_MS` is the
   * sweeper's to end; each would leave a joining request's change unprocessed. Nor a run whose
   * request decided its writebacks (`simulate`): it runs as its requester decided, not as another.
   */
  oldestQueued(
    input: WorkflowConcurrencyKeyInput & { readonly joinable?: boolean }
  ): Promise<WorkflowRunRecord | null>
  /**
   * What a run id names, in one read: its run, or the join a request recorded under it. At most
   * one of them exists.
   */
  getRequested(params: { readonly projectId: string; readonly id: string }): Promise<{
    readonly run: WorkflowRunRecord | null
    readonly join: WorkflowRunJoinRecord | null
  }>
  /**
   * In a transaction, holds a run id until it ends: requests for one run id are admitted one at a
   * time, whatever their key, so a repeat finds the run or the join the first one recorded. A
   * store that runs one write transaction at a time has nothing to do.
   */
  lockRunId(params: { readonly projectId: string; readonly id: string }): Promise<void>
  /**
   * How many runs a queued run waits behind: the runs of its key in progress, and those queued
   * before it. 0 for a run with no key, or one no longer queued.
   */
  countAhead(params: { readonly projectId: string; readonly id: string }): Promise<number>
  finish(input: FinishWorkflowRunInput): Promise<WorkflowRunRecord>
  getById(params: { projectId: string; id: string }): Promise<WorkflowRunRecord | null>
  /** The runs of these executions, in first-occurrence input order; a missing one is omitted. */
  getByExecutionIds(params: {
    readonly projectId: string
    readonly executionIds: readonly string[]
  }): Promise<readonly WorkflowRunRecord[]>
  list(input: ListWorkflowRunsInput): Promise<ListWorkflowRunsResult>
  /** When each of the same runs ran and how it ended, the newest first: enough to draw them. */
  listSpans(input: ListWorkflowRunSpansInput): Promise<readonly RunSpan[]>
  listLatestByWorkflowIds(input: ListLatestWorkflowRunsInput): Promise<ListLatestWorkflowRunsResult>
}

export interface WorkflowAgentNodeRunStorage {
  create(input: CreateWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord>
  /**
   * Takes the oldest node of the project that is ready, on the store's clock: a queued node starts,
   * and a running one whose lease ended resumes under a new token, unless a hand-back holds it back.
   * The claim holds it for `RUN_LEASE_MS`. Concurrent claims take different nodes.
   */
  claimNext(input: ClaimNextRunInput): Promise<TakenRun<WorkflowAgentNodeRunRecord> | null>
  /** Extends the lease by `RUN_LEASE_MS` from now. False once the token no longer holds the node. */
  renew(input: RenewWorkflowAgentNodeRunInput): Promise<boolean>
  /** Ends the lease now, so the next claim takes the node. False once it is not the token's. */
  handBack(input: HandBackWorkflowAgentNodeRunInput): Promise<boolean>
  cancel(input: CancelWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord>
  finish(input: FinishWorkflowAgentNodeRunInput): Promise<WorkflowAgentNodeRunRecord>
  getByNodeRunId(params: {
    projectId: string
    nodeRunId: string
  }): Promise<WorkflowAgentNodeRunRecord | null>
  list(input: ListWorkflowAgentNodeRunsInput): Promise<ListWorkflowAgentNodeRunsResult>
}

export interface WorkflowNodeRunStorage {
  /** Records the node as running, and as the run's `currentNodeIndex`. */
  start(input: StartWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord>
  /** Records a failed attempt of a running node, which goes on to its next one. */
  retry(input: RetryWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord>
  /** Takes the waiting node of a resumed run back to running. */
  resume(input: ResumeWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord>
  /** Restarts the failed or cancelled node of a retried run, on its next attempt. */
  restart(input: RestartWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord>
  finish(input: FinishWorkflowNodeRunInput): Promise<WorkflowNodeRunRecord>
  getById(params: { projectId: string; id: string }): Promise<WorkflowNodeRunRecord | null>
  list(input: ListWorkflowNodeRunsInput): Promise<ListWorkflowNodeRunsResult>
}
