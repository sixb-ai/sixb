import { ActionRunFailedError } from "@sixb/core"
import { isSixbError, type SixbCodedError } from "@sixb/core/internal/errors"
import {
  createWorkflowNodeFailure,
  type WorkflowNodeDefinition,
  type WorkflowNodeFailureIdentity,
} from "@sixb/core/internal/workflows"
import type { WorkflowNodeExecutionContext } from "./node-executor"

/**
 * A node's error in the workflow's durable vocabulary, naming the node. A step's timeout, a child
 * that failed and a definition that changed already are, and keep their own codes.
 */
export function workflowNodeFailure(
  error: unknown,
  input: {
    readonly node: WorkflowNodeDefinition
    readonly context: Pick<WorkflowNodeExecutionContext, "workflow" | "job">
    readonly nodeRunId?: string
  }
): SixbCodedError {
  if (isSixbError(error) && KEPT_CODES.has(error.code)) return error

  return createWorkflowNodeFailure(error, {
    workflowId: input.context.workflow.id,
    workflowRunId: input.context.job.id,
    nodeId: input.node.id,
    ...(input.nodeRunId ? { nodeRunId: input.nodeRunId } : {}),
    child: workflowNodeFailureChild(input.node, error),
  })
}

const KEPT_CODES: ReadonlySet<string> = new Set([
  "workflow.step_timeout",
  "workflow.child_failed",
  "workflow.definition_changed",
])

function workflowNodeFailureChild(
  node: WorkflowNodeDefinition,
  error: unknown
): WorkflowNodeFailureIdentity["child"] {
  switch (node.type) {
    case "step":
      return { type: "step", stepId: node.step.id }
    case "action":
      return {
        type: "action",
        actionId: node.action.id,
        ...(error instanceof ActionRunFailedError ? { actionRunId: error.runId } : {}),
      }
    case "agent":
      return { type: "agent", agentStepId: node.agentStep.id }
    case "intervention":
      return { type: "intervention", interventionId: node.intervention.id }
    case "sleep":
      return { type: "sleep" }
    case "end":
      return { type: "end" }
    case "workflow":
    case "forEach":
      return { type: "workflow", childWorkflowId: node.workflow.id }
  }
}
