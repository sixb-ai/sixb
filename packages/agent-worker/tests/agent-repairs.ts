import type { AgentRepairsHost } from "@sixb/core/internal/agents"
import {
  agentRunSessionHost,
  repairAgentLiveness,
  repairAgentWork,
} from "@sixb/core/internal/agents"

/** One round of the orchestrator's agent repairs, both passes, as its maintenance runs them. */
export async function repairAgentsOnce(host: AgentRepairsHost): Promise<void> {
  const sessions = agentRunSessionHost(host)
  if (!sessions) throw new Error("The host has none of the storage agents need.")
  await Promise.all([repairAgentLiveness(host, sessions), repairAgentWork(host, sessions)])
}

/**
 * Runs the orchestrator's agent repairs, at once and then every 30 s, as its maintenance does: no
 * worker runs them. Under fake timers they run as the test moves the clock. One round at a time,
 * and the returned stop waits for the round in flight, so none touches storage after the test. A
 * round that fails is logged, so a broken repair is named rather than seen as a timeout.
 */
export function startAgentRepairs(host: AgentRepairsHost): () => Promise<void> {
  let round: Promise<void> | null = null
  const repair = () => {
    round ??= repairAgentsOnce(host)
      .catch((error: unknown) => console.error("[test] Agent repairs failed.", error))
      .finally(() => {
        round = null
      })
  }

  repair()
  const timer = setInterval(repair, 30_000)
  return async () => {
    clearInterval(timer)
    await round
  }
}
