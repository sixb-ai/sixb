import {
  type AgentRepairsHost,
  agentRunSessionHost,
  repairAgentLiveness,
  repairAgentWork,
} from "../../agents/repairs"
import type { MaintenancePass } from "../loop"
import { recoveryPass } from "./recovery-pass"

/**
 * The agent repairs, as two passes the loop runs apart: `agent-liveness` ends lapsed turns and
 * computer sessions, and `agent-work` finishes held calls, inboxes and indexing, whose actions can
 * be slow. None without the storage agents need.
 */
export function agentPasses(host: AgentRepairsHost): readonly MaintenancePass[] {
  const sessions = agentRunSessionHost(host)
  if (!sessions) return []

  return [
    recoveryPass("agent-liveness", (signal) => repairAgentLiveness(host, sessions, signal)),
    recoveryPass("agent-work", (signal) => repairAgentWork(host, sessions, signal)),
  ]
}
