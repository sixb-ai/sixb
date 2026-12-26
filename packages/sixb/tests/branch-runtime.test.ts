import { describe, expect, test } from "bun:test"
import { assertBranchServing, unreachable } from "../src/lib/branch-runtime"
import { resolveBrowserTopology } from "../src/lib/browser-topology"
import { errorRemediation } from "../src/lib/errors"

// A dev process of `sixb dev --branch`: on this computer only, with the key the supervisor lets
// people in with, and in words when production's storage is out of reach.

const here = resolveBrowserTopology({ role: "dev" })
const KEY = "k".repeat(43)

/** A connection refused the way Bun's PostgreSQL client says it, under the provider's error. */
function refused(): Error {
  const connection = Object.assign(new Error("Failed to connect"), {
    code: "ECONNREFUSED",
    hostname: "db.shop.internal",
    port: 5432,
  })
  return new Error("[SixbPg] Could not open the branch.", { cause: connection })
}

describe("a branch on a developer's computer", () => {
  // Guard check: return early in `assertBranchServing` (`lib/branch-runtime.ts`) without a key: a
  // SIXB_BRANCH set by hand serves a branch nobody can sign into, and nothing says why.
  test("serves only with the key `sixb dev --branch` gives it", () => {
    const refusal = (() => {
      try {
        assertBranchServing({
          hosted: null,
          topology: here,
          env: { SIXB_BRANCH: "feature/churn", SIXB_BRANCH_COPY: "feature/churn@1a2b3c4d" },
        })
        return null
      } catch (error) {
        return error
      }
    })()

    expect(String(refusal)).toContain("nothing gave this computer the key")
    expect(errorRemediation(refusal)).toContain("Run `sixb dev --branch`")
    expect(() =>
      assertBranchServing({ hosted: null, topology: here, env: { SIXB_BRANCH_KEY: KEY } })
    ).not.toThrow()
  })

  // Guard check: drop `assertServedHereOnly` from `assertBranchServing`: the dev process serves
  // production's data over plain http to the whole network.
  test("answers this computer only", () => {
    expect(() =>
      assertBranchServing({
        hosted: null,
        topology: resolveBrowserTopology({ role: "dev", host: "0.0.0.0" }),
        env: { SIXB_BRANCH_KEY: KEY },
      })
    ).toThrow("A branch runs on this computer only")
  })
})

describe("a connection production's storage refused", () => {
  test("says which host it could not reach, and that reaching it is the developer's to set up", () => {
    const error = unreachable(refused())

    expect(error?.message).toStartWith(
      "[SixbDev] This computer could not reach db.shop.internal:5432: "
    )
    expect(error?.message).toContain("reaching it is yours to set up")
    expect(errorRemediation(error)).toContain("VPN")
  })

  test("names production's storage when the failure names no host", () => {
    const anonymous = Object.assign(new Error("Connection timed out"), { code: "CONNECT_TIMEOUT" })

    expect(unreachable(anonymous)?.message).toContain("could not reach production's storage")
  })

  test("is told apart from any other failure", () => {
    expect(unreachable(new Error("relation does not exist"))).toBeNull()
    expect(unreachable(Object.assign(new Error("denied"), { code: "28P01" }))).toBeNull()
  })
})
