import { captureSixbFailure } from "../errors/internal"
import type { SixbFailure } from "../errors/types"
import { appendEventsIn } from "../events/log-entries"
import type { RunExecution, Storage, StorageTransaction } from "../storage"
import { AGENT_RUN_FAILURE_CODES } from "../storage/agents/types"
import type {
  WorkflowNodeRunRecord,
  WorkflowRunFailureCode,
  WorkflowRunRecord,
} from "../storage/workflow-runs"
import { waitsOnNode } from "../storage/workflow-runs/wait"
import { workflowRunCorrelationId, workflowRunEndedEvents } from "./run-events"

export interface FailWaitingWorkflowRunInput {
  readonly projectId: string
  readonly runId: string
  /** The node the run waits on. */
  readonly nodeRunId: string
  /** The claim that took the run as it waits: the run ends under it, and only while it holds it. */
  readonly execution: RunExecution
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
 * Ends `failed` a waiting run that cannot go on, with what it waited on: its agent step ends, and
 * its node fails. Its events are logged with it. Null when the run no longer waits on that node, or another claim holds it now.
 *
 * The run is taken as a resume takes it, under the claim's token. The locks are taken in the order
 * every writer takes them: the agent step's row, the node, then the run.
 */
export async function failWaitingWorkflowRun(
  storage: Pick<Storage, "transaction">,
  input: FailWaitingWorkflowRunInput
): Promise<FailedWaitingWorkflowRun | null> {
  const { projectId, runId, execution } = input

  return storage
    .transaction(async (tx) => {
      const runs = tx.workflowRuns
      if (!runs) throw new Error("[Sixb] Workflow storage disappeared while ending a run.")

      const waiting = await runs.getById({ projectId, id: runId })
      if (!waiting || !waitsOnNode(waiting, input.nodeRunId)) return null

      const nodeRun = await runs.nodes.getById({ projectId, id: input.nodeRunId })
      const failure = input.failure(waiting, nodeRun)
      if (nodeRun) await endWaitOf(tx, nodeRun, input.error)

      const node =
        nodeRun?.status === "waiting" || nodeRun?.status === "running"
          ? await runs.nodes.finish({
              projectId,
              id: nodeRun.id,
              status: "failed",
              error: failure,
              executionToken: execution.token,
            })
          : null

      // Taken as a resume takes it, under the run's lock: it ends only if it still waits on the
      // node, under this claim.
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

      await appendEventsIn(tx, {
        projectId,
        correlationId: await workflowRunCorrelationId(tx, run),
        events: await workflowRunEndedEvents(runs, run, node ? [node] : []),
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

/** What the run waited on ends with it: an agent step still going. */
async function endWaitOf(tx: StorageTransaction, nodeRun: WorkflowNodeRunRecord, error: unknown) {
  const { projectId } = nodeRun
  if (nodeRun.nodeType !== "agent" || !tx.workflowRuns) return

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
