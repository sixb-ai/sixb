import { ActionRunFailedError } from "@sixb/core"
import { isSixbError, type SixbCodedError } from "@sixb/core/internal/errors"
import {
  createWorkflowNodeFailure,
  type WorkflowNodeDefinition,
  type WorkflowNodeFailureIdentity,
  WorkflowValidationError,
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

  const reason = errorReason(error, input.node)

  return createWorkflowNodeFailure(error, {
    workflowId: input.context.workflow.id,
    workflowRunId: input.context.job.id,
    nodeId: input.node.id,
    ...(input.nodeRunId ? { nodeRunId: input.nodeRunId } : {}),
    ...(reason ? { reason } : {}),
    child: workflowNodeFailureChild(input.node, error),
  })
}

/** The longest reason a failure keeps: a sentence, never a payload. */
const REASON_LIMIT = 240

/**
 * What the error said, in a line: the first line of its message, bounded, never its stack. A
 * step's is what the project's code said. Any other node's is kept when nobody expected it, such
 * as a store that failed: a validation error may quote the value it refused, an AI task's error
 * what the model saw, and a failed action run is its own record, so those say what happened through
 * their failure alone. Sixb's errors speak through their codes and are left out.
 */
function errorReason(error: unknown, node: WorkflowNodeDefinition): string | undefined {
  if (!(error instanceof Error) || isSixbError(error)) return undefined

  const expected =
    error instanceof WorkflowValidationError ||
    error instanceof ActionRunFailedError ||
    node.type === "agent"
  if (node.type !== "step" && expected) return undefined

  const [line = ""] = error.message.trim().split("\n")
  const reason = line.trim()
  if (!reason) return undefined

  return reason.length > REASON_LIMIT ? `${reason.slice(0, REASON_LIMIT - 1)}…` : reason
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
