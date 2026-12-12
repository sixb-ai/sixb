import type { DomainEventLog } from "../events/service"
import type { LoggingService } from "../logging/service"
import type { Storage, SubagentRunRecord } from "../storage"
import { RUN_LEASE_MS } from "../storage/run-claim"
import { type AgentApprovalRepairHost, repairAgentApprovals } from "./approval-repair"
import { endLapsedComputerSessions } from "./computer-presence"
import { afterAgentRunFinished, repairAgentInboxes, stopAgentRunChild } from "./run-after-finish"
import { createBrokerStreamSink, isolateStreamSink, withAgentActivityStream } from "./run-events"
import { endLapsedAgentRuns } from "./run-liveness"
import type { AgentRunPlanDefinitions } from "./run-plan"
import type { AgentRunSessionHost } from "./run-session"
import { getAgentTurnIndexing } from "./turn-vectors/indexing"

/** The host the repairs run on: the project's, or any view of it that has these. */
export type AgentRepairsHost = AgentApprovalRepairHost & {
  readonly storage: Storage
  readonly events: Pick<DomainEventLog, "emit">
  readonly definitions: AgentRunPlanDefinitions & AgentApprovalRepairHost["definitions"]
  readonly logging?: LoggingService
}

/**
 * The session host a run's session opens against outside a worker: the API's, for a runner on a
 * computer, and the orchestrator's, for the repairs. Null without the storage agents need.
 */
export function agentRunSessionHost(host: AgentRepairsHost): AgentRunSessionHost | null {
  const { storage } = host
  if (!storage.agents || !storage.auth || !storage.aiUsage || !storage.aiCosts) return null
  const sessions: AgentRunSessionHost = {
    projectId: host.id,
    storage: storage as AgentRunSessionHost["storage"],
    broker: host.broker,
    events: isolateStreamSink(
      withAgentActivityStream(
        createBrokerStreamSink({ broker: host.broker, projectId: host.id }),
        host.broker
      )
    ),
    domainEvents: host.events,
    security: host.definitions.security,
    sdk: host,
    definitions: host.definitions,
    logging: host.logging,
    // A turn ended here stops its children and resumes on calls already decided.
    afterFinish: (run) => afterAgentRunFinished(sessions, run),
  }
  return sessions
}

/**
 * Repairs what a turn's end, or a crash, left undone, in the orchestrator: no agent worker may be
 * running, and a runner on a computer has none behind it. Each repair goes on when another fails,
 * and the next pass tries that one again.
 *
 * - Turns and children whose lease lapsed end interrupted: nothing claims a running turn again.
 * - Children whose parent ended are cancelled.
 * - Held calls are repaired: expired, run after a crash, and their turns resumed.
 * - What a turn's end did not start from a thread's inbox, it starts.
 * - Every conversation whose turn vectors are behind is asked for, which is how existing
 *   conversations get indexed.
 * - Computer sessions no `sixb` renewed end.
 */
export async function repairAgents(host: AgentRepairsHost): Promise<void> {
  const sessions = agentRunSessionHost(host)
  if (!sessions) return
  const agents = sessions.storage.agents

  await repair("end lapsed agent runs", async () => {
    // Runs whose runner stopped renewing them first: their children's parents end with them.
    await endLapsedAgentRuns(sessions, { leaseMs: RUN_LEASE_MS })
    await cancelOrphanedSubagents(sessions)
  })
  await repair("repair Agent approvals", () => repairAgentApprovals({ host, agents }))
  await repair("repair Agent thread inboxes", () => repairAgentInboxes(sessions))
  await repair("ask to index Agent threads", async () => {
    await getAgentTurnIndexing(host)?.repair()
  })
  await repair("end lapsed computer sessions", () => endLapsedComputerSessions(host, agents))
}

async function repair(what: string, run: () => Promise<void>): Promise<void> {
  try {
    await run()
  } catch (error) {
    console.error(`[Sixb] Could not ${what}; retrying.`, error)
  }
}

/** Cancels the queued and running children whose parent is no longer an active conversation. */
async function cancelOrphanedSubagents(sessions: AgentRunSessionHost): Promise<void> {
  const { projectId } = sessions
  const runs = sessions.storage.agents.runs
  let offset = 0

  for (;;) {
    const active = await runs.list({
      projectId,
      kinds: ["subagent"],
      statuses: ["queued", "running"],
      order: "asc",
      limit: 100,
      offset,
    })
    const children = active.runs.filter((run): run is SubagentRunRecord => run.kind === "subagent")
    if (children.length === 0) return

    const parents = await runs.getByIds({
      projectId,
      ids: [...new Set(children.map((run) => run.parentRunId))],
    })
    const parentsById = new Map(parents.map((run) => [run.id, run]))

    await Promise.all(
      children.map(async (run) => {
        const parent = parentsById.get(run.parentRunId)
        const active = parent?.status === "queued" || parent?.status === "running"
        if (parent?.kind === "conversation" && active) return
        try {
          await stopAgentRunChild(sessions, run, "The parent Agent run is no longer active.")
        } catch (error) {
          console.error(
            `[Sixb] Could not cancel subagent run '${run.id}' of an ended parent; retrying later.`,
            error
          )
        }
      })
    )

    if (!active.hasMore) return
    // The active set may shrink while children are cancelled; a later pass catches any shifted row.
    offset += children.length
  }
}
