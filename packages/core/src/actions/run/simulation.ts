import { createHash } from "node:crypto"
import type { ActionSimulationTools } from "../types"

const PREFIX = /^[a-z][a-z0-9]*$/
const SUFFIX_LENGTH = 12

/**
 * The tools `.simulate()` gets for a run. Ids derive from the run id and their position, so a run
 * that two processes execute, or that a retry with the same `runId` repeats, simulates the same ids.
 */
export function createSimulationTools(runId: string): ActionSimulationTools {
  let issued = 0

  return {
    id(prefix) {
      if (typeof prefix !== "string" || !PREFIX.test(prefix)) {
        throw new Error(
          `[Sixb] simulated.id() takes a prefix of lowercase letters and digits, such as "inv": ` +
            `got ${JSON.stringify(prefix)}.`
        )
      }

      issued += 1
      const suffix = createHash("sha256")
        .update(`${runId}:${issued}`)
        .digest("hex")
        .slice(0, SUFFIX_LENGTH)

      return `sim_${prefix}_${suffix}`
    },
  }
}
