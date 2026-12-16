import type { Broker } from "../broker"
import { type AgentExecutionHost, bindDurableAgentExecution } from "../execution/agent"
import type { AgentApprovalCursor, AgentApprovalRecord, AgentStorage } from "../storage"
import { resumeDecidedAgentTurn } from "./approval-continuation"
import { getAgentApprovalExecutor } from "./approval-executor"
import {
  AGENT_APPROVAL_EXECUTION_LEASE_MS,
  announceAgentApprovals,
  isAwaitingApprovalRun,
  listTurnApprovals,
  stopAgentTurn,
  turnResumeReadiness,
} from "./approvals"
import {
  AgentRunScopeError,
  type AgentRunScopeHost,
  resolveAgentRunExecutionScope,
} from "./run-scope"

/** The host the repair runs held calls and resumes turns on. */
export type AgentApprovalRepairHost = AgentRunScopeHost &
  AgentExecutionHost & { readonly broker: Broker }

const REPAIR_PAGE_SIZE = 100

/**
 * The repair pass for held calls, after a crash or a resume held back:
 * - expire the calls nobody decided in time;
 * - run the approved calls whose run was lost, once their claim is stale, so that two repairs, or a
 *   repair and the decision still running the call, never both run it;
 * - resume the paused turns whose calls are all decided, and stop the ones that never can, so that
 *   no turn is tried again and again. The thread's next message reports their calls.
 */
export async function repairAgentApprovals(input: {
  readonly host: AgentApprovalRepairHost
  readonly agents: AgentStorage
  readonly now?: Date
  /** Stops before the next turn: each one can run an action. */
  readonly signal?: AbortSignal
}): Promise<void> {
  const { host, agents } = input
  const now = input.now ?? new Date()

  for (;;) {
    const expired = await agents.approvals.expireDue({
      projectId: host.id,
      now,
      limit: REPAIR_PAGE_SIZE,
    })
    await announceAgentApprovals(host.broker, expired)
    if (expired.length < REPAIR_PAGE_SIZE) break
  }

  const staleBefore = new Date(now.getTime() - AGENT_APPROVAL_EXECUTION_LEASE_MS)
  const turns = new Map<string, AgentApprovalRecord[]>()
  let after: AgentApprovalCursor | undefined
  for (;;) {
    const page = await agents.approvals.listRepairable({
      projectId: host.id,
      claimableBefore: staleBefore,
      limit: REPAIR_PAGE_SIZE,
      ...(after === undefined ? {} : { after }),
    })
    for (const approval of page) {
      turns.set(approval.runId, [...(turns.get(approval.runId) ?? []), approval])
    }

    const last = page.at(-1)
    if (!last || page.length < REPAIR_PAGE_SIZE) break
    after = { createdAt: last.createdAt, id: last.id }
  }

  for (const [runId, approvals] of turns) {
    input.signal?.throwIfAborted()
    try {
      await repairTurn({ host, agents, runId, approvals, now, staleBefore })
    } catch (error) {
      console.error(
        `[Sixb] Could not repair the approvals of Agent run '${runId}'; retrying.`,
        error
      )
    }
  }
}

async function repairTurn(input: {
  readonly host: AgentApprovalRepairHost
  readonly agents: AgentStorage
  readonly runId: string
  readonly approvals: readonly AgentApprovalRecord[]
  readonly now: Date
  readonly staleBefore: Date
}): Promise<void> {
  const { host, agents, runId, now, staleBefore } = input

  for (const approval of input.approvals) {
    if (approval.status !== "approved" || approval.outcome !== undefined) continue

    const claimed = await agents.approvals.claimExecution({
      projectId: host.id,
      id: approval.id,
      claimedAt: now,
      staleBefore,
    })
    // An outcome is recorded either way: when the turn's sign-in ended, it says the call did not run.
    if (claimed) await getAgentApprovalExecutor(host).complete(claimed)
  }

  const run = await agents.runs.getById({ projectId: host.id, id: runId })
  if (run?.kind !== "conversation") return
  const stop = async (why: string) => {
    await stopAgentTurn(agents, host.broker, run)
    console.warn(`[Sixb] Agent run '${run.id}' will not resume: ${why}`)
  }

  if (!isAwaitingApprovalRun(run)) return stop("it did not pause for approval.")
  const readiness = turnResumeReadiness(
    await listTurnApprovals(agents, { projectId: host.id, runId })
  )
  if (readiness === "waiting") return
  if (readiness === "closed") return stop("one of its calls was set aside.")

  let sixb: ReturnType<typeof bindDurableAgentExecution>
  try {
    // As its requester, with the grants they have now: what a decision would have done.
    const scope = await resolveAgentRunExecutionScope(host, {
      runId: run.id,
      executionId: run.executionId,
      authority: { type: "inherited" },
    })
    sixb = bindDurableAgentExecution(host, scope)
  } catch (error) {
    if (!(error instanceof AgentRunScopeError)) throw error
    return stop("the sign-in its requester asked with has ended.")
  }

  // A refusal Sixb can try again, such as an AI limit, waits for the next pass; any other stops it.
  await resumeDecidedAgentTurn(sixb, run.id)
}
