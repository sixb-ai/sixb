import type { Broker } from "../broker"
import type { SixbRuntimeContext } from "../runtime/types"
import {
  type AgentRunRecord,
  type AgentStorage,
  AgentStorageError,
  type ConversationAgentRunRecord,
  type FinishQueuedAgentRunInput,
} from "../storage/agents"
import { isAwaitingApprovalRun, stopAgentTurn } from "./approvals"
import { AgentRequestError } from "./errors"
import {
  publishAgentRunActivity,
  publishAgentRunCancel,
  publishAgentRunFinished,
} from "./streams/protocol"

/**
 * Stop a turn. A queued turn ends here, before any worker starts it. A running turn receives the
 * stop signal its worker obeys, so it is still running when this returns. A turn paused on held
 * calls is returned as it ended, `awaiting_approval`, and never resumes: its waiting calls are
 * cancelled. Who may stop it is the caller's decision.
 */
export async function cancelAgentRun(
  runtime: Pick<SixbRuntimeContext, "projectId" | "broker" | "storage">,
  run: ConversationAgentRunRecord
): Promise<ConversationAgentRunRecord> {
  const storage = runtime.storage.agents
  if (!storage) {
    throw new AgentRequestError("storage_unavailable", "[Sixb] Agent storage is not configured.")
  }

  let current = run
  if (current.status === "queued") {
    const queued = await endQueuedRun(runtime, storage, current, { status: "cancelled" })
    if (queued.ended) {
      if (queued.run.kind !== "conversation") {
        throw new Error(`[Sixb] Agent run '${queued.run.id}' changed kind.`)
      }
      return queued.run
    }

    if (queued.run?.kind !== "conversation") {
      throw new AgentRequestError("run_not_found", `[Sixb] Agent run '${run.id}' was not found.`)
    }
    current = queued.run
  }

  if (current.status === "running") {
    const recorded = await requestAgentRunCancel({ ...runtime, storage }, current.id)
    // It may have paused since it was read: nothing was recorded, and it is stopped as a paused one.
    if (recorded.kind !== "conversation" || !isAwaitingApprovalRun(recorded)) {
      // A computer running it hears of no cancel on the broker: this brings its next renewal forward.
      await publishAgentRunActivity(runtime.broker, current, { cancelRequested: true }).catch(
        (error: unknown) =>
          console.error(`[Sixb] Agent run '${current.id}' cancel activity publish failed:`, error)
      )
      return current
    }
    current = recorded
  }

  // A paused turn is stopped from resuming: its waiting calls are cancelled, and the thread's next
  // message reports them and the decided ones. Nothing left to stop means it resumed already.
  if (
    isAwaitingApprovalRun(current) &&
    (await stopAgentTurn(storage, runtime.broker, current)) > 0
  ) {
    return current
  }

  throw new AgentRequestError(
    "run_not_active",
    `[Sixb] Agent run '${current.id}' is not active: it is ${current.status}.`
  )
}

/**
 * Ask a running turn or child to stop. The cancel is recorded on the run first, so its run token
 * stops working at once, its session over HTTP serves only its end, and a runner the broker does not
 * reach learns of it from storage; the broker's cancel then stops a runner that hears it right away.
 * Returns the run as it is then: one that ended first is not asked anything.
 */
export async function requestAgentRunCancel(
  host: { readonly projectId: string; readonly broker: Broker; readonly storage: AgentStorage },
  runId: string
): Promise<AgentRunRecord> {
  const run = await host.storage.runs.requestCancel({ projectId: host.projectId, id: runId })
  await publishAgentRunCancel(host.broker, { projectId: host.projectId, runId }).catch(
    (error: unknown) =>
      console.error(`[Sixb] Agent run '${runId}' cancel could not be sent to its runner:`, error)
  )
  return run
}

/**
 * End a queued run before any runner starts it: cancelled, or failed with why nothing could start
 * it. A runner may have started it after the caller's read but before `finishQueued` locked it: then
 * the run comes back as it is now, for the caller to stop as a running one. A retained control record
 * is safe even if the worker has not attached its cancel subscription yet.
 */
export async function endQueuedRun(
  runtime: Pick<SixbRuntimeContext, "projectId" | "broker">,
  storage: AgentStorage,
  run: AgentRunRecord,
  end: Pick<FinishQueuedAgentRunInput, "status" | "error">
): Promise<
  | { readonly ended: true; readonly run: AgentRunRecord }
  | { readonly ended: false; readonly run: AgentRunRecord | null }
> {
  try {
    const ended = await storage.runs.finishQueued({
      ...end,
      projectId: runtime.projectId,
      id: run.id,
    })
    await publishQueuedRunEnd(runtime, ended)
    return { ended: true, run: ended }
  } catch (error) {
    if (!(error instanceof AgentStorageError) || error.code !== "invalid_state") throw error
  }

  const current = await storage.runs.getById({ projectId: runtime.projectId, id: run.id })
  return { ended: false, run: current }
}

/** The run has ended once stored; its stream learns it best-effort. */
async function publishQueuedRunEnd(
  runtime: Pick<SixbRuntimeContext, "broker">,
  run: AgentRunRecord
): Promise<void> {
  try {
    await publishAgentRunFinished(runtime.broker, run)
  } catch (error) {
    console.error(`[Sixb] Agent run '${run.id}' ${run.status} stream publish failed:`, error)
  }
}
