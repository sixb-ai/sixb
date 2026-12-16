import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { getApiPublicOrigin } from "@sixb/core/internal/runtime"
import { loadProductionSixb } from "../src/lib/production"
import type { ProductionRole } from "../src/lib/production-roles"

const ENTRY = join(import.meta.dir, "fixtures", "production-role", "sixb.config.ts")
const ROLES: readonly ProductionRole[] = ["web", "orchestrator", "worker", "worker-group"]

const previousOrigin = process.env.SIXB_PUBLIC_ORIGIN

afterEach(() => {
  if (previousOrigin === undefined) delete process.env.SIXB_PUBLIC_ORIGIN
  else process.env.SIXB_PUBLIC_ORIGIN = previousOrigin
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
