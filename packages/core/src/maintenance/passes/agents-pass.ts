import { type AgentRepairsHost, repairAgentLiveness, repairAgentWork } from "../../agents/repairs"
import type { MaintenancePass } from "../loop"
import { recoveryPass } from "./recovery-pass"

/**
 * The agent repairs, as two passes the loop runs apart: `agent-liveness` ends lapsed turns and
 * computer sessions (`repairAgentLiveness`), and `agents` finishes held calls, inboxes and
 * indexing (`repairAgentWork`), whose actions can be slow.
 */
export function agentsPasses(host: AgentRepairsHost): readonly MaintenancePass[] {
  return [
    recoveryPass("agent-liveness", (signal) => repairAgentLiveness(host, signal)),
    recoveryPass("agents", (signal) => repairAgentWork(host, signal)),
  ]
}
