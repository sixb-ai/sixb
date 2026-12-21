import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { getApiPublicOrigin } from "@sixb/core/internal/runtime"
import { loadProductionSixb } from "../src/lib/production"
import type { ProductionRole } from "../src/lib/production-roles"
import { constructedInRoles } from "./fixtures/production-role/sixb.config"

const ENTRY = join(import.meta.dir, "fixtures", "production-role", "sixb.config.ts")
const ROLES: readonly ProductionRole[] = ["web", "orchestrator", "worker", "worker-group"]

const previous = {
  SIXB_PUBLIC_ORIGIN: process.env.SIXB_PUBLIC_ORIGIN,
  SIXB_ROLE: process.env.SIXB_ROLE,
}

afterEach(() => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

describe("loadProductionSixb", () => {
  // Reproduce: drop `recordApiPublicOrigin` from `loadProductionSixb`. The orchestrator, which has
  // no flag of its own, then finishes a held call whose Action creates a download URL, and the
  // Action fails for want of the origin `SIXB_PUBLIC_ORIGIN` names.
  test("tells every role's host where the API is reached", async () => {
    process.env.SIXB_PUBLIC_ORIGIN = "https://shop.example.com"

    for (const role of ROLES) {
      const { sixb } = await loadProductionSixb({ entry: ENTRY, role })

      expect(getApiPublicOrigin(sixb), role).toBe("https://shop.example.com")
    }
  })

  // Reproduce: drop the `SIXB_ROLE` line from `loadProductionSixb`. Every role's providers then
  // size their database connections as a script's, 20 where a web server's budget is 6.
  test("says the role before the project constructs its providers", async () => {
    for (const role of ROLES) {
      await loadProductionSixb({ entry: ENTRY, role })

      expect(constructedInRoles.at(-1)).toBe(role)
    }
  })

  test("takes `--public-origin` over the environment", async () => {
    process.env.SIXB_PUBLIC_ORIGIN = "https://env.example.com"

    const { sixb } = await loadProductionSixb({
      entry: ENTRY,
      role: "worker",
      publicOrigin: "https://flag.example.com",
    })

    expect(getApiPublicOrigin(sixb)).toBe("https://flag.example.com")
  })
})
