import { randomUUID } from "node:crypto"
import { captureSixbFailure } from "../errors/internal"
import type { SixbFailure } from "../errors/types"
import type { Storage } from "../storage"
import { AGENT_RUN_FAILURE_CODES } from "../storage/agents/types"
import type {
  WorkflowNodeRunRecord,
  WorkflowRunFailureCode,
  WorkflowRunRecord,
} from "../storage/workflow-runs"
import { waitsOnNode } from "../storage/workflow-runs/wait"

export interface FailWaitingWorkflowRunInput {
  readonly projectId: string
  readonly runId: string
  /** The node the run waits on. */
  readonly nodeRunId: string
  /** Why it ends: what its agent step, if it waited on one, ends with too. */
  readonly error: unknown
  /** The run's failure, from the run and the node it waited on, as read under their locks. */
  readonly failure: (
    run: WorkflowRunRecord,
    nodeRun: WorkflowNodeRunRecord | null
  ) => SixbFailure<WorkflowRunFailureCode>
}

export interface FailedWaitingWorkflowRun {
  /** The node it waited on, failed; null when it had already ended. */
  readonly node: WorkflowNodeRunRecord | null
  readonly run: WorkflowRunRecord
  readonly failure: SixbFailure<WorkflowRunFailureCode>
}

/**
 * Ends `failed` a waiting run that cannot go on, with what it waited on: its pending review is
 * cancelled, its agent step ends, and its node fails. Null when the run no longer waits on that
 * node: another delivery or an answer moved it on, and it is theirs.
 *
 * The run is taken as a resume takes it, with a token of its own, so it ends only while nothing
 * holds it. The locks are taken in the order every writer takes them: the review or the agent
 * step's row, the node, then the run.
 */
export async function failWaitingWorkflowRun(
  storage: Pick<Storage, "transaction">,
  input: FailWaitingWorkflowRunInput
): Promise<FailedWaitingWorkflowRun | null> {
  const { projectId, runId } = input
  const execution = {
    token: `runx_${randomUUID()}`,
    queueLeaseExpiresAt: new Date(Date.now() + 60_000),
  }

  return storage
    .transaction(async (tx) => {
      const runs = tx.workflowRuns
      if (!runs) throw new Error("[Sixb] Workflow storage disappeared while ending a run.")

      const waiting = await runs.getById({ projectId, id: runId })
      if (!waiting || !waitsOnNode(waiting, input.nodeRunId)) return null

      const nodeRun = await runs.nodes.getById({ projectId, id: input.nodeRunId })
      const failure = input.failure(waiting, nodeRun)
      if (nodeRun) await endWaitOf(tx, nodeRun, input.error)

      // Nothing holds a waiting run, so its node ends without a token.
      const node =
        nodeRun?.status === "waiting" || nodeRun?.status === "running"
          ? await runs.nodes.finish({ projectId, id: nodeRun.id, status: "failed", error: failure })
          : null

      // Taken as a resume takes it, under the run's lock: it ends only if it still waits on the
      // node. A run another delivery moved on is that delivery's.
      const taken = await runs.resume({
        projectId,
        id: runId,
        nodeRunId: input.nodeRunId,
        execution,
      })
      if (taken.outcome !== "resumed") throw new MovedOn()

      const run = await runs.finish({
        projectId,
        id: runId,
        executionToken: execution.token,
        status: "failed",
        error: failure,
      })

      return { node, run, failure }
    })
    .catch((reason: unknown) => {
      if (reason instanceof MovedOn) return null
      throw reason
    })
}

/** Rolls back an end that found the run moved on under its lock. */
class MovedOn extends Error {
  readonly name = "MovedOn"
}

/** What the run waited on ends with it: a review still pending, an agent step still going. */
async function endWaitOf(tx: Storage, nodeRun: WorkflowNodeRunRecord, error: unknown) {
  const { projectId } = nodeRun

  if (nodeRun.nodeType === "intervention" && tx.workflowInterventions) {
    const { interventions } = await tx.workflowInterventions.list({
      projectId,
      nodeRunId: nodeRun.id,
      statuses: ["pending"],
      limit: 1,
    })
    const pending = interventions[0]
    if (pending) await tx.workflowInterventions.cancel({ projectId, id: pending.id })
  }

  if (nodeRun.nodeType === "agent" && tx.workflowRuns) {
    const agentNode = await tx.workflowRuns.agentNodes.getByNodeRunId({
      projectId,
      nodeRunId: nodeRun.id,
    })
    if (agentNode?.status !== "queued" && agentNode?.status !== "running") return

    await tx.workflowRuns.agentNodes.cancel({
      projectId,
      nodeRunId: nodeRun.id,
      error: captureSixbFailure(error, {
        allowedCodes: AGENT_RUN_FAILURE_CODES,
        defaultCode: "internal.unexpected",
      }),
    })
  }
}
