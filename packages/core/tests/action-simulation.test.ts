import { describe, expect, test } from "bun:test"
import { createSimulationTools } from "../src/actions/run/simulation"

describe("simulated ids", () => {
  // Guard check: drop the run id or the position from the hash in `createSimulationTools`
  // (`actions/run/simulation.ts`): the runs below collide.
  test("depend on the run and their position only", () => {
    const first = createSimulationTools("act_1")
    const again = createSimulationTools("act_1")
    const other = createSimulationTools("act_2")

    const ids = [first.id("inv"), first.id("inv")]

    expect(ids[0]).toMatch(/^sim_inv_[0-9a-f]{12}$/)
    expect(ids[0]).not.toBe(ids[1])
    expect([again.id("inv"), again.id("inv")]).toEqual(ids)
    expect(other.id("inv")).not.toBe(ids[0])
  })

  test.each(["", "Inv", "inv-1", "1inv", "inv_1"])("refuse the prefix %p", (prefix) => {
    expect(() => createSimulationTools("act_1").id(prefix)).toThrow(
      "simulated.id() takes a prefix of lowercase letters and digits"
    )
  })
})
