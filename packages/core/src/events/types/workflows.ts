import type { SixbFailure } from "../../errors/types"
import type { WorkflowNodeRunType, WorkflowRunFailureCode } from "../../storage/workflow-runs/types"
import type { WorkflowRunSource } from "../../workflows/types"
import type { EventEnvelope } from "../envelope"

export interface WorkflowRunQueuedEvent extends EventEnvelope {
  type: "workflow.run.queued"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    queuedAt: string
    jobId?: string
    source?: WorkflowRunSource
    /** The key the run shares its workflow's concurrency limit under; empty for workflow-wide. */
    concurrencyKey?: string
    /** For a run a workflow node started: the run that waits on it. */
    parentRunId?: string
  }
}

/** A failed run went back to the queue, to restart at `nodeIndex`, under the same run id. */
export interface WorkflowRunRetriedEvent extends EventEnvelope {
  type: "workflow.run.retried"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    /** The node it restarts at: the one that failed, or the one after the last that ran. */
    nodeIndex: number
    nodeId?: string
    retriedAt: string
  }
}

export interface WorkflowRunStartedEvent extends EventEnvelope {
  type: "workflow.run.started"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    startedAt: string
    /** For a run a workflow node started: the run that waits on it. */
    parentRunId?: string
  }
}

export interface WorkflowRunNodeStartedEvent extends EventEnvelope {
  type: "workflow.run.node.started"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    nodeRunId: string
    nodeIndex: number
    totalNodes: number
    nodeType: WorkflowNodeRunType
    nodeId: string
    nodeKey: string
    startedAt: string
  }
}

export interface WorkflowRunWaitingEvent extends EventEnvelope {
  type: "workflow.run.waiting"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    waitingAt: string
  }
}

export interface WorkflowRunNodeWaitingEvent extends EventEnvelope {
  type: "workflow.run.node.waiting"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    nodeRunId: string
    nodeIndex: number
    totalNodes: number
    nodeType: "step" | "intervention" | "agent" | "sleep" | "workflow" | "forEach"
    nodeId: string
    nodeKey: string
    waitingAt: string
    /** What the run waits for: a step waits to `retry`, a workflow node for its `children`. */
    reason: "intervention" | "agent" | "sleep" | "retry" | "children"
    /** When the run is due, for a wait that ends at a known time. */
    wakeAt?: string
  }
}

/** A node that runs on a condition, which was false: the run went on without it. */
export interface WorkflowRunNodeSkippedEvent extends EventEnvelope {
  type: "workflow.run.node.skipped"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    nodeRunId: string
    nodeIndex: number
    totalNodes: number
    nodeType: WorkflowNodeRunType
    nodeId: string
    nodeKey: string
    skippedAt: string
  }
}

export interface WorkflowRunNodeFinishedEvent extends EventEnvelope {
  type: "workflow.run.node.finished"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    nodeRunId: string
    nodeIndex: number
    totalNodes: number
    nodeType: WorkflowNodeRunType
    nodeId: string
    nodeKey: string
    status: "succeeded" | "failed" | "cancelled"
    finishedAt: string
    error?: SixbFailure<WorkflowRunFailureCode>
  }
}

export interface WorkflowRunFinishedEvent extends EventEnvelope {
  type: "workflow.run.finished"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    status: "succeeded" | "failed" | "cancelled"
    finishedAt: string
    error?: SixbFailure<WorkflowRunFailureCode>
    /** For a run a workflow node started: the run that waits on it, whose page counts it. */
    parentRunId?: string
  }
}

export interface WorkflowInterventionRequestedEvent extends EventEnvelope {
  type: "workflow.intervention.requested"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    nodeRunId: string
    interventionId: string
    pendingInterventionId: string
    requestedAt: string
  }
}

export interface WorkflowInterventionSubmittedEvent extends EventEnvelope {
  type: "workflow.intervention.submitted"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    nodeRunId: string
    interventionId: string
    pendingInterventionId: string
    submittedAt: string
  }
}

export interface WorkflowInterventionCancelledEvent extends EventEnvelope {
  type: "workflow.intervention.cancelled"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    nodeRunId: string
    interventionId: string
    pendingInterventionId: string
    cancelledAt: string
  }
}

export interface WorkflowInterventionExpiredEvent extends EventEnvelope {
  type: "workflow.intervention.expired"
  topic: "workflows"
  partitionKey: string
  payload: {
    workflowId: string
    runId: string
    nodeRunId: string
    interventionId: string
    pendingInterventionId: string
    expiredAt: string
  }
}

export type WorkflowEvent =
  | WorkflowRunQueuedEvent
  | WorkflowRunRetriedEvent
  | WorkflowRunStartedEvent
  | WorkflowRunNodeStartedEvent
  | WorkflowRunWaitingEvent
  | WorkflowRunNodeWaitingEvent
  | WorkflowRunNodeSkippedEvent
  | WorkflowRunNodeFinishedEvent
  | WorkflowRunFinishedEvent
  | WorkflowInterventionRequestedEvent
  | WorkflowInterventionSubmittedEvent
  | WorkflowInterventionCancelledEvent
  | WorkflowInterventionExpiredEvent
