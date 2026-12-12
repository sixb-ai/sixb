import { type AgentRepairsHost, repairAgents } from "../../agents/repairs"
import type { MaintenancePass } from "../loop"
import { recoveryPass } from "./recovery-pass"

/** Repairs what agent turns left undone (see `repairAgents`): no agent worker may be running. */
export function agentsPass(host: AgentRepairsHost): MaintenancePass {
  return recoveryPass("agents", async () => {
    await repairAgents(host)
  })
}
