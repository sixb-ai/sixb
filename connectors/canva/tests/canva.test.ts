import { afterEach, describe, expect, test } from "bun:test"
import { canva } from "../src"
import { CONTEXT, json, OPTIONS, recordFetch } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const GRANT = {
  accessToken: "fresh-access",
  authorizationContext: { user_id: "user-1", team_id: "team-1" },
}

describe("Canva connector", () => {
  test.each([
    ["scopes", { scopes: [] }, "scopes must name at least one Canva scope"],
    [
      "distinct scopes",
      { scopes: ["design:meta:read", "design:meta:read"] },
      "scopes must not contain duplicates",
    ],
    ["a positive timeout", { timeoutMs: 0 }, "timeoutMs must be an integer >= 1"],
  ] as const)("requires %s", (_label, options, message) => {
    expect(() => canva({ ...OPTIONS, ...options })).toThrow(message)
  })

  test("loads with an absent client, which signing in and refreshing name", async () => {
    const calls = recordFetch(() => json({}))

    for (const field of ["clientId", "clientSecret"] as const) {
      for (const absent of [undefined, " "] as string[]) {
        const { authentication } = canva({ ...OPTIONS, [field]: absent })
        const authorization = { ...CONTEXT, redirectUri: "https://api.example/callback" }

        expect(() => authentication.authorizationUrl(authorization, { state: "s" })).toThrow(field)

        // Any kind but retryable would mark the grant as needing a new sign-in.
        const error = await Promise.resolve(
          authentication.refresh(CONTEXT, { accessToken: "access", refreshToken: "refresh" })
        ).catch((caught: unknown) => caught)
        expect(error).toMatchObject({
          kind: "retryable",
          message: `[SixbCanva] ${field} must not be empty.`,
        })
      }
    }
    expect(calls).toHaveLength(0)
  })

  test("offers the user and team of the grant as the account to connect", async () => {
    const calls = recordFetch(() => json({ profile: { display_name: "Ada Lovelace" } }))

    const accounts = await canva(OPTIONS).discoverAccounts(CONTEXT, {
      ...GRANT,
      scopes: ["design:meta:read", "profile:read"],
    })

    expect(accounts).toEqual([
      { id: "user-1:team-1", label: "Ada Lovelace", description: "Team team-1" },
    ])
    expect(calls.map((call) => call.url.pathname)).toEqual(["/rest/v1/users/me/profile"])
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer fresh-access")
  })

  test("still offers the account when its name cannot be read", async () => {
    recordFetch(() => json({ code: "permission_denied" }, 403))

    const accounts = await canva(OPTIONS).discoverAccounts(CONTEXT, {
      ...GRANT,
      scopes: ["profile:read"],
    })

    expect(accounts[0]).toMatchObject({ id: "user-1:team-1", label: "Canva user user-1" })
  })

  test("does not read the profile when the grant lacks its scope", async () => {
    const calls = recordFetch(() => json({ profile: { display_name: "Ada Lovelace" } }))

    const accounts = await canva(OPTIONS).discoverAccounts(CONTEXT, {
      ...GRANT,
      scopes: ["design:meta:read"],
    })

    expect(accounts).toEqual([
      { id: "user-1:team-1", label: "Canva user user-1", description: "Team team-1" },
    ])
    expect(calls).toHaveLength(0)
  })
})
