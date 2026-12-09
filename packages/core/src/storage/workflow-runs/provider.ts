import { agentServiceAccountId } from "../../agents/authority"
import type { ExecutionStorage } from "../executions"
import { findAgentRunExecution, findPrimitiveRunExecution } from "../executions/run-link"
import { planRunClaim, type RunClaimPlan } from "../run-claim"
import { WorkflowRunError } from "./errors"
import type { ClaimWorkflowRunInput, WorkflowRunClaim, WorkflowRunRecord } from "./types"

/** What a delivery does with a workflow run, and the shape it records when it starts the run. */
export type WorkflowRunClaimPlan =
  | (Extract<RunClaimPlan<WorkflowRunRecord>, { readonly take: true }> & {
      readonly definitionHash?: string
    })
  | { readonly take: false; readonly claim: WorkflowRunClaim }

/**
 * `planRunClaim`, and then the workflow: a run this worker would take, of a workflow it doesn't
 * define, stays as it is. Only a run that would be taken is asked about, so a finished or held run
 * of a removed workflow still settles or waits as any other.
 */
export function planWorkflowRunClaim(
  run: WorkflowRunRecord,
  input: ClaimWorkflowRunInput
): WorkflowRunClaimPlan {
  const plan = planRunClaim(run, input)
  if (!plan.take || !input.definitionHashes) return plan

  const definitionHash = input.definitionHashes.get(run.workflowId)
  if (definitionHash === undefined) return { take: false, claim: { outcome: "unknown", run } }

  // A run taken back is checked against the shape first, and records it only once it passes.
  return plan.outcome === "started" ? { ...plan, definitionHash } : plan
}

/** Validate the semantic link between a durable workflow run and its immutable execution. */
export async function assertWorkflowRunExecution(input: {
  readonly executions: ExecutionStorage
  readonly projectId: string
  readonly executionId: string
  readonly runId: string
  readonly workflowId: string
}): Promise<void> {
  const execution = await findPrimitiveRunExecution({
    executions: input.executions,
    projectId: input.projectId,
    executionId: input.executionId,
    primitive: { kind: "workflow", id: input.workflowId, runId: input.runId },
    sourceTypes: ["execution", "schedule", "event"],
  })
  if (!execution) {
    invalidExecution(input.executionId, input.runId)
  }

  if (execution.source.type === "schedule" || execution.source.type === "event") {
    if (execution.requestedBy !== undefined) {
      invalidExecution(input.executionId, input.runId)
    }
    return
  }

  // ExecutionStorage already validates the immutable parent reference, correlation id, and
  // requested-by propagation. This boundary only owns the workflow-specific source restriction.
  if (execution.source.type !== "execution") {
    invalidExecution(input.executionId, input.runId)
  }
}

/** Validate the semantic link between a Workflow Agent-node run and its child execution. */
export async function assertWorkflowAgentNodeRunExecution(input: {
  readonly executions: ExecutionStorage
  readonly projectId: string
  readonly executionId: string
  readonly nodeRunId: string
  readonly actorId: string
  readonly workflowExecutionId: string
}): Promise<void> {
  const execution = await findAgentRunExecution({
    executions: input.executions,
    projectId: input.projectId,
    executionId: input.executionId,
    runId: input.nodeRunId,
    authority: { type: "managed", serviceAccountId: agentServiceAccountId(input.actorId) },
  })
  if (
    !execution ||
    execution.source.type !== "execution" ||
    execution.source.executionId !== input.workflowExecutionId
  ) {
    throw new WorkflowRunError(
      `[Sixb] Execution '${input.executionId}' does not authorize Workflow Agent-node run '${input.nodeRunId}'.`
    )
  }
}

function invalidExecution(executionId: string, runId: string): never {
  throw new WorkflowRunError(
    `[Sixb] Execution '${executionId}' does not authorize workflow run '${runId}'.`
  )
}
