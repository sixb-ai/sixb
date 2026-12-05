import type { CreateWorkflowInterventionInput, WorkflowInterventionRecord } from "./types"

/**
 * Whether a create asks again for an intervention that is already pending: the same node of the
 * same run. A run that parks again on its review gets the one it asked for, never a second.
 */
export function repeatsInterventionRequest(
  existing: WorkflowInterventionRecord,
  input: CreateWorkflowInterventionInput
): boolean {
  return (
    existing.status === "pending" &&
    existing.workflowId === input.workflowId &&
    existing.workflowRunId === input.workflowRunId &&
    existing.nodeRunId === input.nodeRunId &&
    existing.nodeIndex === input.nodeIndex &&
    existing.nodeId === input.nodeId &&
    existing.nodeKey === input.nodeKey &&
    existing.interventionId === input.interventionId
  )
}
