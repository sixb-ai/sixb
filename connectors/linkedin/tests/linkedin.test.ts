import { afterEach, describe, expect, test } from "bun:test"
import { DEFAULT_LINKEDIN_VERSION, linkedin } from "../src"
import {
  CONTEXT,
  createTestClient,
  DEFAULT_OPTIONS,
  json,
  recorder,
  testTokenSource,
} from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("linkedin connector", () => {
  test("sends the required versioned Rest.li headers and resolves live tokens", async () => {
    let tokenNumber = 0
    const calls = recorder([json({ id: 1, name: "Acme", type: "BUSINESS" })])
    const client = await createTestClient(
      {},
      testTokenSource(() => `token-${++tokenNumber}`)
    )

    await client.adAccounts.get(1)

    expect(calls[0]?.headers.get("authorization")).toBe("Bearer token-1")
    expect(calls[0]?.headers.get("linkedin-version")).toBe(DEFAULT_LINKEDIN_VERSION)
    expect(calls[0]?.headers.get("x-restli-protocol-version")).toBe("2.0.0")
    expect(calls[0]?.headers.get("accept")).toBe("application/json")
  })

  test("accepts an explicit API version and normalizes a base URL override", async () => {
    const calls = recorder([json({ id: 9, name: "Acme", type: "BUSINESS" })])
    const client = await createTestClient({
      version: "202607",
      baseUrl: "https://example.test/rest",
    })

    await client.adAccounts.get(9)

    expect(calls[0]?.url).toBe("https://example.test/rest/adAccounts/9")
    expect(calls[0]?.headers.get("linkedin-version")).toBe("202607")
  })

  test("loads with an absent client, which signing in and refreshing name", async () => {
    const calls = recorder([])
    const authorization = { ...CONTEXT, redirectUri: "https://api.example/callback" }

    for (const field of ["clientId", "clientSecret"] as const) {
      for (const absent of [undefined, " "] as string[]) {
        const { authentication } = linkedin({ ...DEFAULT_OPTIONS, [field]: absent })

        expect(() => authentication.authorizationUrl(authorization, { state: "s" })).toThrow(field)

        // Any kind but retryable would mark the grant as needing a new sign-in.
        const error = await Promise.resolve(
          authentication.refresh(CONTEXT, { accessToken: "access", refreshToken: "refresh" })
        ).catch((caught: unknown) => caught)
        expect(error).toMatchObject({
          kind: "retryable",
          message: `[SixbLinkedin] ${field} must not be empty.`,
        })
      }
    }
    expect(calls).toHaveLength(0)
  })

  test("validates configuration and resource identifiers early", async () => {
    expect(() => linkedin({ ...DEFAULT_OPTIONS, version: "v2" })).toThrow("YYYYMM")
    expect(() => linkedin({ ...DEFAULT_OPTIONS, baseUrl: " " })).toThrow(
      "baseUrl must not be empty"
    )
    expect(() =>
      linkedin({ ...DEFAULT_OPTIONS, accountType: "organization", scopes: ["r_ads"] })
    ).toThrow("requires rw_organization_admin")

    const client = await createTestClient()
    expect(client.account).toEqual({
      type: "ad-account",
      id: "urn:li:sponsoredAccount:123",
      label: "Acme Ads",
      description: "LinkedIn ad account",
    })
    expect(() => client.adAccount("not-a-number")).toThrow("positive numeric ID")
  })

  test("rejects an empty token returned by the managed token source", async () => {
    let resolutions = 0
    const client = await createTestClient(
      { retry: { maxRetries: 2, delayMs: () => 0 } },
      testTokenSource(() => {
        resolutions++
        return " "
      })
    )
    await expect(client.adAccounts.get(1)).rejects.toThrow("empty access token")
    expect(resolutions).toBe(1)
  })
})
