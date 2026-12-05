import type { Principal } from "../auth"
import type { SixbFailure } from "../errors/types"
import type { Storage } from "../storage"
import type { AgentRunFailureCode } from "../storage/agents"
import { isStorageSerializationFailure } from "../storage/errors"
import type {
  CancelledWorkflowRun,
  WorkflowNodeRunRecord,
  WorkflowRunFailureCode,
} from "../storage/workflow-runs"

export interface CancelWorkflowRunWithWaitsInput {
  readonly projectId: string
  readonly runId: string
  readonly cancelledAt: Date
  readonly error: SixbFailure<WorkflowRunFailureCode>
  /** Why an agent step the run waits for ends. */
  readonly agentError: (node: WorkflowNodeRunRecord) => SixbFailure<AgentRunFailureCode>
  readonly cancelledBy?: Principal
}

/** A park or a node start that lands during a cancel makes it go round again; this many times. */
const CANCEL_ATTEMPTS = 5
const CANCEL_BACKOFF_MS = 20

/**
 * Ends a run `cancelled` with what it waits for, in one transaction: its pending review and its
 * agent step, then its nodes and the run. That is the order every writer of them takes their locks
 * in: an answer locks its review, then the run; an agent step its own row, its node, then the run;
 * a worker a node, then the run. A node that started or parked after the first read makes the
 * storage cancel refuse, and the cancel goes round again, so no wait outlives the run.
 */
export async function cancelWorkflowRunWithWaits(
  storage: Pick<Storage, "transaction">,
  input: CancelWorkflowRunWithWaitsInput
): Promise<CancelledWorkflowRun> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await cancelOnce(storage, input)
    } catch (error) {
      if (!isStorageSerializationFailure(error) || attempt >= CANCEL_ATTEMPTS) throw error
      await new Promise((resolve) => setTimeout(resolve, CANCEL_BACKOFF_MS * attempt))
    }
  }
}

async function cancelOnce(
  storage: Pick<Storage, "transaction">,
  input: CancelWorkflowRunWithWaitsInput
): Promise<CancelledWorkflowRun> {
  const { projectId, runId, cancelledAt } = input

  return storage.transaction(async (tx) => {
    const runs = tx.workflowRuns
    if (!runs) throw new Error("[Sixb] Workflow storage disappeared during cancellation.")

    const { nodes } = await runs.nodes.list({
      projectId,
      workflowRunId: runId,
      statuses: ["running", "waiting"],
      order: "asc",
    })

    for (const node of nodes) {
      if (node.nodeType === "agent") {
        const agentNode = await runs.agentNodes.getByNodeRunId({ projectId, nodeRunId: node.id })
        if (agentNode?.status !== "queued" && agentNode?.status !== "running") continue

        await runs.agentNodes.cancel({
          projectId,
          nodeRunId: node.id,
          completedAt: cancelledAt,
          error: input.agentError(node),
        })
      }

      if (node.nodeType === "intervention" && tx.workflowInterventions) {
        const pending = await tx.workflowInterventions.list({
          projectId,
          workflowRunId: runId,
          nodeRunId: node.id,
          statuses: ["pending"],
          limit: 1,
        })
        const intervention = pending.interventions[0]
        if (!intervention) continue

        await tx.workflowInterventions.cancel({
          projectId,
          id: intervention.id,
          cancelledAt,
          ...(input.cancelledBy ? { cancelledBy: input.cancelledBy } : {}),
        })
      }
    }

    return runs.cancel({
      projectId,
      id: runId,
      cancelledAt,
      error: input.error,
      nodeRunIds: nodes.map((node) => node.id),
    })
  })
}
