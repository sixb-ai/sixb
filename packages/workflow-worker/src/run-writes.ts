import type { Broker, SixbFailure, Storage, StorageTransaction } from "@sixb/core"
import { appendEventsIn } from "@sixb/core/internal/events"
import {
  endWorkflowRunChildren,
  workflowRunCorrelationId,
  workflowRunEndedEvents,
} from "@sixb/core/internal/workflows"
import type {
  WorkflowNodeRunRecord,
  WorkflowRunExecution,
  WorkflowRunFailureCode,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "@sixb/core/storage"

export interface EndRunningWorkflowRunInput {
  readonly projectId: string
  readonly storage: Storage
  /** Tells the agent steps of the children the end cancels to stop, when the host has one. */
  readonly broker?: Broker
  readonly runId: string
  /** The claim that holds the run: the writes end it only while it does. */
  readonly execution: WorkflowRunExecution
  readonly status: "failed" | "cancelled"
  readonly error: SixbFailure<WorkflowRunFailureCode>
}

/** Ends a running run no session drives, with the nodes its executions left running. */
export async function endRunningWorkflowRun(
  input: EndRunningWorkflowRunInput
): Promise<WorkflowRunRecord> {
  const { projectId, storage, runId, status, error } = input
  const executionToken = input.execution.token

  const ended = await storage.transaction(async (tx) => {
    const runs = requireRuns(tx)

    const { nodes: running } = await runs.nodes.list({
      projectId,
      workflowRunId: runId,
      statuses: ["running"],
    })
    const nodes: WorkflowNodeRunRecord[] = []
    for (const { id } of running) {
      nodes.push(await runs.nodes.finish({ projectId, id, executionToken, status, error }))
    }

    const run = await runs.finish({ projectId, id: runId, executionToken, status, error })

    await appendEventsIn(tx, {
      projectId,
      correlationId: await workflowRunCorrelationId(tx, run),
      events: await workflowRunEndedEvents(runs, run, nodes),
    })
    return run
  })

  await endWorkflowRunChildren(input, ended)
  return ended
}

/** The run store of a transaction: a worker does not start without one. */
export function requireRuns(tx: StorageTransaction): WorkflowRunStorage {
  if (tx.workflowRuns) return tx.workflowRuns
  throw new Error("[SixbWorkflowWorker] Workflow run storage is not configured.")
}
