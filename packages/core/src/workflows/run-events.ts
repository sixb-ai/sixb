import type { EventDraft } from "../events/types"
import type {
  StorageTransaction,
  WorkflowNodeRunRecord,
  WorkflowRunRecord,
  WorkflowRunStorage,
  WorkflowWaitReason,
} from "../storage"
import type { WorkflowRunSource } from "./types"

// What workflow runs tell the project, from the records each write returns. Whoever writes a run
// appends its event in the same transaction.

export function workflowRunQueuedEvent(
  run: WorkflowRunRecord,
  source?: WorkflowRunSource
): EventDraft {
  return {
    type: "workflow.run.queued",
    payload: {
      ...runPayload(run),
      queuedAt: queuedAtOf(run),
      ...(source === undefined ? {} : { source }),
      ...(run.concurrencyKey === undefined ? {} : { concurrencyKey: run.concurrencyKey }),
    },
  }
}

export function queuedAtOf(run: WorkflowRunRecord): string {
  return (run.queuedAt ?? run.startedAt).toISOString()
}

/** A failed run went back to the queue, to restart at `restart`. */
export function workflowRunRetriedEvent(
  run: WorkflowRunRecord,
  restart: { readonly nodeIndex: number; readonly nodeId?: string },
  retriedAt: Date
): EventDraft {
  return {
    type: "workflow.run.retried",
    payload: { ...runPayload(run), ...restart, retriedAt: retriedAt.toISOString() },
  }
}

/**
 * Keyed by the start, which a claim that resumes the run keeps: a worker that died before it could
 * say so leaves it to the next one.
 */
export function workflowRunStartedEvent(run: WorkflowRunRecord): EventDraft {
  const startedAt = run.startedAt.toISOString()
  return {
    type: "workflow.run.started",
    payload: { ...runPayload(run), startedAt },
    idempotencyKey: `workflow.run.started:${run.id}:${startedAt}`,
  }
}

export function workflowRunWaitingEvent(run: WorkflowRunRecord, waitingAt: Date): EventDraft {
  return {
    type: "workflow.run.waiting",
    payload: { ...runPayload(run), waitingAt: waitingAt.toISOString() },
  }
}

export function workflowRunResumedEvent(run: WorkflowRunRecord, resumedAt: Date): EventDraft {
  return {
    type: "workflow.run.resumed",
    payload: { ...runPayload(run), resumedAt: resumedAt.toISOString() },
  }
}

export function workflowRunFinishedEvent(run: WorkflowRunRecord): EventDraft {
  return {
    type: "workflow.run.finished",
    payload: {
      ...runPayload(run),
      status: terminalStatus(run.status, `Workflow run '${run.id}'`),
      finishedAt: finishedAt(run.finishedAt, `Workflow run '${run.id}'`),
      ...(run.error ? { error: run.error } : {}),
    },
  }
}

export function workflowNodeStartedEvent(
  node: WorkflowNodeRunRecord,
  totalNodes: number
): EventDraft {
  return {
    type: "workflow.run.node.started",
    payload: { ...nodePayload(node, totalNodes), startedAt: node.startedAt.toISOString() },
  }
}

export interface WorkflowNodeWait {
  readonly reason: WorkflowWaitReason
  readonly waitingAt: Date
  /** Set when the wait ends at a known time. */
  readonly wakeAt?: Date
}

export function workflowNodeWaitingEvent(
  node: WorkflowNodeRunRecord,
  totalNodes: number,
  wait: WorkflowNodeWait
): EventDraft {
  const { nodeType } = node
  if (nodeType === "action" || nodeType === "end") {
    throw new Error(`[Sixb] Workflow node run '${node.id}' is a ${nodeType}, which never waits.`)
  }

  return {
    type: "workflow.run.node.waiting",
    payload: {
      ...nodePayload(node, totalNodes),
      nodeType,
      waitingAt: wait.waitingAt.toISOString(),
      reason: wait.reason,
      ...(wait.wakeAt ? { wakeAt: wait.wakeAt.toISOString() } : {}),
    },
  }
}

/** A node whose condition was false: recorded as it is skipped. */
export function workflowNodeSkippedEvent(
  node: WorkflowNodeRunRecord,
  totalNodes: number
): EventDraft {
  return {
    type: "workflow.run.node.skipped",
    payload: { ...nodePayload(node, totalNodes), skippedAt: node.startedAt.toISOString() },
  }
}

export function workflowNodeFinishedEvent(
  node: WorkflowNodeRunRecord,
  totalNodes: number
): EventDraft {
  return {
    type: "workflow.run.node.finished",
    payload: {
      ...nodePayload(node, totalNodes),
      status: terminalStatus(node.status, `Workflow node run '${node.id}'`),
      finishedAt: finishedAt(node.finishedAt, `Workflow node run '${node.id}'`),
      ...(node.error ? { error: node.error } : {}),
    },
  }
}

/**
 * What tells of a run that ended with nodes it left unfinished. Their count is that of the shape the
 * run last ran on, which a deploy that changed or removed the workflow leaves as it was. A run an
 * older version started recorded none: it counts the nodes it got to.
 */
export async function workflowRunEndedEvents(
  runs: Pick<WorkflowRunStorage, "definitions">,
  run: WorkflowRunRecord,
  nodes: readonly WorkflowNodeRunRecord[]
): Promise<readonly EventDraft[]> {
  if (nodes.length === 0) return [workflowRunFinishedEvent(run)]

  const { projectId, definitionHash: hash } = run
  const ranOn = hash === undefined ? null : await runs.definitions.get({ projectId, hash })
  const reached = Math.max(...nodes.map(({ nodeIndex }) => nodeIndex)) + 1
  const totalNodes = ranOn?.shape.nodes.length ?? reached

  return [
    ...nodes.map((node) => workflowNodeFinishedEvent(node, totalNodes)),
    workflowRunFinishedEvent(run),
  ]
}

/** The id a run's events share, read where its record is written. A run may have lost even that. */
export async function workflowRunCorrelationId(
  tx: Pick<StorageTransaction, "executions">,
  run: Pick<WorkflowRunRecord, "projectId" | "id" | "executionId">
): Promise<string> {
  const execution = await tx.executions.getById({ projectId: run.projectId, id: run.executionId })
  return execution?.correlationId ?? run.id
}

function runPayload(run: WorkflowRunRecord) {
  return {
    workflowId: run.workflowId,
    runId: run.id,
    ...(run.parentRunId === undefined ? {} : { parentRunId: run.parentRunId }),
  }
}

function nodePayload(node: WorkflowNodeRunRecord, totalNodes: number) {
  return {
    workflowId: node.workflowId,
    runId: node.workflowRunId,
    nodeRunId: node.id,
    nodeIndex: node.nodeIndex,
    totalNodes,
    nodeType: node.nodeType,
    nodeId: node.nodeId,
    nodeKey: node.nodeKey,
  }
}

function terminalStatus(
  status: WorkflowRunRecord["status"] | WorkflowNodeRunRecord["status"],
  subject: string
): "succeeded" | "failed" | "cancelled" {
  if (status === "succeeded" || status === "failed" || status === "cancelled") return status
  throw new Error(`[Sixb] ${subject} has not ended.`)
}

function finishedAt(at: Date | undefined, subject: string): string {
  if (at) return at.toISOString()
  throw new Error(`[Sixb] ${subject} ended without a time.`)
}
