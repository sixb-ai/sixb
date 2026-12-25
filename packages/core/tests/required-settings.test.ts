import { afterEach, describe, expect, test } from "bun:test"
import { requireInProduction } from "../src"

// What each connector and sign-in asks of production is `scripts/tests/connector-settings.test.ts`'s;
// what a branch is excused from, `on-branch/gates.branch.ts`'s.

const NODE_ENV = process.env.NODE_ENV

afterEach(() => {
  process.env.NODE_ENV = NODE_ENV
})

describe("requireInProduction", () => {
  test("refuses production what is left out or blank, naming every one", () => {
    process.env.NODE_ENV = "production"

    expect(() =>
      requireInProduction("SixbAcme", {
        clientId: undefined,
        clientSecret: "",
        region: " ",
        webhookUrl: null,
        account: "a-1",
      })
    ).toThrow(
      "[SixbAcme] Missing clientId, clientSecret, region, webhookUrl: production does not start without."
    )
  })

  test("takes an optional one left out, never blank", () => {
    process.env.NODE_ENV = "production"

    expect(() => requireInProduction("SixbAcme", {}, { accountId: undefined })).not.toThrow()
    for (const accountId of ["", Number(undefined)]) {
      expect(() => requireInProduction("SixbAcme", {}, { accountId })).toThrow("Missing accountId")
    }
  })

  // A resolver answers at each call, such as from a vault: nothing says yet what it returns.
  test("takes a value, or a function that will answer", () => {
    process.env.NODE_ENV = "production"

    expect(() => requireInProduction("SixbAcme", { apiKey: "key" })).not.toThrow()
    expect(() => requireInProduction("SixbAcme", { apiKey: () => "" })).not.toThrow()
  })

  test("asks nothing of a developer's computer", () => {
    process.env.NODE_ENV = "development"

    expect(() => requireInProduction("SixbAcme", { apiKey: undefined })).not.toThrow()
  })
})
