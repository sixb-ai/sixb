import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test"
import { ConnectorOAuthError } from "@sixb/core"
import { procore } from "../src"
import {
  CONTEXT,
  CREDENTIALS,
  connectServiceAccount,
  form,
  json,
  recordFetch,
  rejection,
  runTimers,
} from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  jest.useRealTimers()
  setSystemTime()
})

const issued = (token: string, extra: Record<string, unknown> = {}) =>
  json({ access_token: token, token_type: "bearer", expires_in: 5400, created_at: 1, ...extra })

describe("Procore service account", () => {
  test("signs in with the client credentials grant, then reuses the token", async () => {
    const calls = recordFetch((call) =>
      call.url.host === "login.procore.com" ? issued("service-1") : json([])
    )
    const client = await connectServiceAccount()

    await client.company(7).projectStages.list()
    await client.company(7).projectStages.list()

    expect(calls.map((call) => `${call.method} ${call.url.href}`)).toEqual([
      "POST https://login.procore.com/oauth/token",
      "GET https://api.procore.com/rest/v1.0/companies/7/project_stages",
      "GET https://api.procore.com/rest/v1.0/companies/7/project_stages",
    ])
    expect(form(calls[0])).toEqual({
      grant_type: "client_credentials",
      client_id: "client-id",
      client_secret: "client-secret",
    })
    expect(calls[2]?.headers.get("authorization")).toBe("Bearer service-1")
  })

  test("shares one sign-in between concurrent requests", async () => {
    const calls = recordFetch((call) =>
      call.url.host === "login.procore.com" ? issued("service-1") : json([])
    )
    const stages = (await connectServiceAccount()).company(7).projectStages

    await Promise.all([stages.list(), stages.list(), stages.list()])

    expect(calls.filter((call) => call.url.pathname === "/oauth/token")).toHaveLength(1)
  })

  test("keeps the token until a minute before its expiry", async () => {
    const issuedAt = Date.now()
    let signIns = 0
    recordFetch((call) =>
      call.url.pathname === "/oauth/token" ? issued(`service-${++signIns}`) : json([])
    )
    const stages = (await connectServiceAccount()).company(7).projectStages

    await stages.list()
    setSystemTime(new Date(issuedAt + 5_330_000))
    await stages.list()

    expect(signIns).toBe(1)

    setSystemTime(new Date(issuedAt + 5_350_000))
    await stages.list()

    expect(signIns).toBe(2)
  })

  test("signs in again once Procore rejects the token", async () => {
    let signIns = 0
    const calls = recordFetch((call) => {
      if (call.url.pathname === "/oauth/token") return issued(`service-${++signIns}`)

      return call.headers.get("authorization") === "Bearer service-1"
        ? json({ error: "The access token is invalid" }, 401)
        : json([])
    })

    await (await connectServiceAccount()).company(7).projectStages.list()

    expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
      null,
      "Bearer service-1",
      null,
      "Bearer service-2",
    ])
  })

  test("sends the sign-in again after a 5xx: the grant has no side effect", async () => {
    let attempts = 0
    recordFetch((call) => {
      if (call.url.pathname !== "/oauth/token") return json([])

      return ++attempts === 1 ? json({}, 503) : issued("service-1")
    })
    const stages = (await connectServiceAccount()).company(7).projectStages
    jest.useFakeTimers()

    await runTimers(stages.list())

    expect(attempts).toBe(2)
  })

  test("says why the service account could not sign in", async () => {
    recordFetch(() =>
      json({ error: "invalid_client", error_description: "Client authentication failed" }, 401)
    )
    const stages = (await connectServiceAccount()).company(7).projectStages

    expect(String(await rejection(stages.list()))).toContain(
      "[SixbProcore] The service account could not sign in (HTTP 401: invalid_client: Client authentication failed)."
    )
  })

  test("names the company to route through when listing companies", async () => {
    const calls = recordFetch((call) =>
      call.url.pathname === "/oauth/token" ? issued("service-1") : json([])
    )

    await (await connectServiceAccount()).companies.list({ companyId: 7 })

    expect(calls[1]?.headers.get("procore-company-id")).toBe("7")
  })

  test("waits on each company's rate limit apart", async () => {
    const calls = recordFetch((call) => {
      if (call.url.pathname === "/oauth/token") return issued("service-1")

      const spent = call.headers.get("procore-company-id") === "7"
      return json(
        [],
        200,
        spent
          ? {
              "X-Rate-Limit-Remaining": "0",
              "X-Rate-Limit-Reset": String(Math.floor(Date.now() / 1000) + 30),
            }
          : {}
      )
    })
    const client = await connectServiceAccount()

    await client.company(7).projectStages.list()
    await client.company(8).projectStages.list()

    expect(calls.map((call) => call.headers.get("procore-company-id"))).toEqual([null, "7", "8"])
  })

  test("signs in on the environment's sign-in host", async () => {
    const calls = recordFetch((call) =>
      call.url.pathname === "/oauth/token" ? issued("service-1") : json([])
    )

    await (await connectServiceAccount({ environment: "sandbox" })).companies.list({ companyId: 7 })

    expect(calls.map((call) => call.url.origin)).toEqual([
      "https://login-sandbox.procore.com",
      "https://sandbox.procore.com",
    ])
  })

  test("needs its credentials to connect, not to load", async () => {
    const adapter = procore({ auth: { clientId: "", clientSecret: "" } })

    expect(String(await rejection(adapter.connect(CONTEXT)))).toContain(
      "[SixbProcore] clientId must not be empty."
    )
  })
})

describe("Procore OAuth", () => {
  const adapter = procore({ auth: { oauth: CREDENTIALS } })
  const authorization = { ...CONTEXT, redirectUri: "https://app.test/callback" }

  test("sends the user to Procore's authorize endpoint", async () => {
    const url = new URL(
      String(await adapter.authentication.authorizationUrl(authorization, { state: "state-1" }))
    )

    expect(url.origin + url.pathname).toBe("https://login.procore.com/oauth/authorize")
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "client-id",
      response_type: "code",
      redirect_uri: "https://app.test/callback",
      state: "state-1",
    })
    expect(adapter.authentication.pkce).toBe("disabled")
  })

  test("exchanges the code, and keeps the redirect URI for the refresh", async () => {
    const calls = recordFetch(() => issued("access-1", { refresh_token: "refresh-1" }))

    const credentials = await adapter.authentication.exchangeCode(authorization, { code: "code-1" })

    expect(form(calls[0])).toEqual({
      grant_type: "authorization_code",
      code: "code-1",
      redirect_uri: "https://app.test/callback",
      client_id: "client-id",
      client_secret: "client-secret",
    })
    expect(credentials).toMatchObject({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      tokenType: "Bearer",
      authorizationContext: { redirect_uri: "https://app.test/callback" },
    })
    expect(credentials.expiresAt?.getTime()).toBeGreaterThan(Date.now() + 5_300_000)
  })

  test("refreshes with the refresh token and the redirect URI", async () => {
    const calls = recordFetch(() => issued("access-2", { refresh_token: "refresh-2" }))

    const credentials = await adapter.authentication.refresh(CONTEXT, {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      authorizationContext: { redirect_uri: "https://app.test/callback" },
    })

    expect(form(calls[0])).toEqual({
      grant_type: "refresh_token",
      refresh_token: "refresh-1",
      redirect_uri: "https://app.test/callback",
      client_id: "client-id",
      client_secret: "client-secret",
    })
    expect(credentials).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" })
  })

  test.each([
    [400, "terminal"],
    [429, "retryable"],
    [503, "ambiguous"],
  ] as const)("classifies a refresh rejected with HTTP %i as %s", async (status, kind) => {
    const calls = recordFetch(() => json({ error: "invalid_grant" }, status))

    const error = await rejection(
      adapter.authentication.refresh(CONTEXT, { accessToken: "a", refreshToken: "r" })
    )

    expect(error).toBeInstanceOf(ConnectorOAuthError)
    expect(error).toMatchObject({ kind })
    expect(calls).toHaveLength(1)
  })

  test("never sends a refresh again when its outcome is unknown", async () => {
    const calls = recordFetch(() => {
      throw new TypeError("socket hang up")
    })

    const error = await rejection(
      adapter.authentication.refresh(CONTEXT, { accessToken: "a", refreshToken: "r" })
    )

    expect(error).toMatchObject({ kind: "ambiguous" })
    expect(calls).toHaveLength(1)
  })

  test("revokes the access token, which revokes its refresh token too", async () => {
    const calls = recordFetch(() => json({}))

    await adapter.authentication.revoke?.(CONTEXT, { accessToken: "a", refreshToken: "r" })

    expect(calls[0]?.url.href).toBe("https://login.procore.com/oauth/revoke")
    expect(form(calls[0])).toEqual({
      token: "a",
      client_id: "client-id",
      client_secret: "client-secret",
    })
  })

  test("names the account after the user the grant acts for", async () => {
    const calls = recordFetch(() =>
      json({ id: 42, login: "ada@example.com", name: "Ada Lovelace" })
    )

    const accounts = await adapter.discoverAccounts(CONTEXT, { accessToken: "access-1" })

    expect(accounts).toEqual([{ id: "42", label: "Ada Lovelace", description: "ada@example.com" }])
    expect(calls[0]?.url.href).toBe("https://api.procore.com/rest/v1.0/me")
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer access-1")
    expect(calls[0]?.headers.has("procore-company-id")).toBe(false)
  })
})

describe("Procore options", () => {
  test.each([
    [{ auth: undefined }, "auth must hold"],
    [{ auth: { clientId: 1, clientSecret: "s" } }, "clientId must be a string"],
    [{ auth: CREDENTIALS, environment: "staging" }, "environment must be one of"],
    [{ auth: CREDENTIALS, timeoutMs: 0 }, "timeoutMs must be an integer >= 1"],
    [{ auth: CREDENTIALS, maxRetries: -1 }, "maxRetries must be an integer >= 0"],
  ])("refuses %j", (options, message) => {
    expect(() => procore(options as never)).toThrow(message)
  })
})
