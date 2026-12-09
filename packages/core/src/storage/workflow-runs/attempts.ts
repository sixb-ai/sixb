import type { SixbFailure } from "../../errors/types"
import type { WorkflowRunFailureCode } from "./types"
import { WORKFLOW_NODE_EARLIER_ERRORS_LIMIT } from "./types"

type WorkflowNodeFailure = SixbFailure<WorkflowRunFailureCode>

/**
 * A node's earlier errors once its latest error is replaced, by a retry or by the node finishing:
 * that error joins them, and only the most recent are kept.
 */
export function withEarlierError(
  earlier: readonly WorkflowNodeFailure[] | undefined,
  replaced: WorkflowNodeFailure | undefined
): readonly WorkflowNodeFailure[] | undefined {
  if (!replaced) return earlier

  return [...(earlier ?? []), replaced].slice(-WORKFLOW_NODE_EARLIER_ERRORS_LIMIT)
}
