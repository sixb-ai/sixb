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
  readonly branch?: AgentRunSessionHost["branch"]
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
    branch: host.branch,
    logging: host.logging,
    // A turn ended here stops its children and resumes on calls already decided.
    afterFinish: (run) => afterAgentRunFinished(sessions, run),
  }
  return sessions
}

/**
 * Ends what nobody renews any more, in the orchestrator's `agent-liveness` pass, whether or not an
 * agent worker runs: a runner on a computer has none behind it. Kept apart from `repairAgentWork`,
 * whose held calls run actions that can take minutes, so a slow one never keeps a turn running.
 *
 * - Turns and children whose lease lapsed end interrupted: nothing claims a running turn again.
 * - Children whose parent ended are cancelled.
 * - Computer sessions no `sixb` renewed end, and their computers go offline.
 */
export async function repairAgentLiveness(
  host: AgentRepairsHost,
  sessions: AgentRunSessionHost,
  signal?: AbortSignal
): Promise<void> {
  const agents = sessions.storage.agents

  await runRepairs(signal, [
    [
      "end lapsed agent runs",
      async () => {
        // Runs whose runner stopped renewing them first: their children's parents end with them.
        await endLapsedAgentRuns(sessions, { leaseMs: RUN_LEASE_MS, signal })
        await cancelOrphanedSubagents(sessions, signal)
      },
    ],
    ["end lapsed computer sessions", () => endLapsedComputerSessions(host, agents)],
  ])
}

/**
 * Finishes what a turn's end, or a crash, left undone, in the orchestrator's `agent-work` pass,
 * whether or not an agent worker runs.
 *
 * - Held calls are repaired: expired, run after a crash, and their turns resumed.
 * - What a turn's end did not start from a thread's inbox, it starts.
 * - Every conversation whose turn vectors are behind is asked for, which is how existing
 *   conversations get indexed.
 */
export async function repairAgentWork(
  host: AgentRepairsHost,
  sessions: AgentRunSessionHost,
  signal?: AbortSignal
): Promise<void> {
  const agents = sessions.storage.agents

  await runRepairs(signal, [
    ["repair Agent approvals", () => repairAgentApprovals({ host, agents, signal })],
    ["repair Agent thread inboxes", () => repairAgentInboxes(sessions)],
    [
      "ask to index Agent threads",
      async () => {
        await getAgentTurnIndexing(host)?.repair()
      },
    ],
  ])
}

/**
 * Runs every repair, each one whether or not the one before failed, until `signal` stops them.
 * Then throws once for those that failed, so the pass reports it and the next one tries again.
 */
async function runRepairs(
  signal: AbortSignal | undefined,
  repairs: readonly (readonly [string, () => Promise<void>])[]
): Promise<void> {
  const failures: { readonly what: string; readonly error: unknown }[] = []

  for (const [what, run] of repairs) {
    signal?.throwIfAborted()
    try {
      await run()
    } catch (error) {
      failures.push({ what, error })
    }
  }

  if (failures.length === 0) return
  const failed = failures.map(({ what, error }) => `${what} (${errorText(error)})`).join("; ")
  throw new AggregateError(
    failures.map(({ error }) => error),
    `[Sixb] Could not ${failed}.`
  )
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Cancels the queued and running children whose parent is no longer an active conversation. */
async function cancelOrphanedSubagents(
  sessions: AgentRunSessionHost,
  signal: AbortSignal | undefined
): Promise<void> {
  const { projectId } = sessions
  const runs = sessions.storage.agents.runs
  let offset = 0

  for (;;) {
    signal?.throwIfAborted()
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
