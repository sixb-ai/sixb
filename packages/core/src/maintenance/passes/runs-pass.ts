import { type RepublishLostRunsInput, republishLostRuns } from "../../workers/lost-runs"
import type { MaintenancePass } from "../loop"
import { recoveryPass } from "./recovery-pass"

export type RunsPassInput = Omit<RepublishLostRunsInput, "now" | "limit">

/** Ends the runs no claim should take up again (see `republishLostRuns`). */
export function runsPass(input: RunsPassInput): MaintenancePass {
  return recoveryPass("runs", async () => {
    await republishLostRuns({ ...input, now: new Date() })
  })
}
