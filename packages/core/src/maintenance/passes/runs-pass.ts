import { type EndLostRunsInput, endLostRuns } from "../../workers/lost-runs"
import type { MaintenancePass } from "../loop"
import { recoveryPass } from "./recovery-pass"

export type RunsPassInput = Omit<EndLostRunsInput, "now" | "limit">

/** The one sweeper for runs: ends those no claim should take up again (see `endLostRuns`). */
export function runsPass(input: RunsPassInput): MaintenancePass {
  return recoveryPass("runs", async () => {
    await endLostRuns({ ...input, now: new Date() })
  })
}
