import type { AgentRepairsHost } from "@sixb/core/internal/agents"
import { repairAgentLiveness, repairAgentWork } from "@sixb/core/internal/agents"

/**
 * Runs the orchestrator's agent repairs, at once and then every 30 s, as its maintenance does: no
 * worker runs them. Under fake timers they run as the test moves the clock. One round at a time,
 * and the returned stop waits for the round in flight, so none touches storage after the test.
 */
export function startAgentRepairs(host: AgentRepairsHost): () => Promise<void> {
  let round: Promise<void> | null = null
  const repair = () => {
    round ??= Promise.allSettled([repairAgentLiveness(host), repairAgentWork(host)]).then(() => {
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
