import type { AgentRepairsHost } from "@sixb/core/internal/agents"
import { repairAgents } from "@sixb/core/internal/agents"

/**
 * The orchestrator's agent repairs, at once and then every 30 s, as its maintenance runs them: no
 * worker runs them. Under fake timers they run as the test moves the clock. Returns their stop.
 */
export function startAgentRepairs(host: AgentRepairsHost): () => void {
  const repair = () => void repairAgents(host)
  repair()
  const timer = setInterval(repair, 30_000)
  return () => clearInterval(timer)
}
