import { afterEach, describe, expect, test } from "bun:test"
import { ConnectorOAuthError } from "@sixb/core"
import { canva } from "../src"
import { CONTEXT, json, OPTIONS, recordFetch, rejection } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const AUTHORIZATION_CONTEXT = { ...CONTEXT, redirectUri: "https://api.sixb.test/callback" }
const BASIC = `Basic ${Buffer.from("client-id:client-secret").toString("base64")}`

const TOKENS = {
  access_token: "access-1",
  refresh_token: "refresh-1",
  token_type: "bearer",
  expires_in: 14_400,
  scope: "design:meta:read design:content:read",
}

const USER = { team_user: { user_id: "user-1", team_id: "team-1" } }

/** A failed attempt that asks to be retried at once, so no test waits on a backoff. */
const RETRY_NOW = { "retry-after": "0" }

/** A grant of user-1, as Sixb stores it. */
const GRANT = {
  accessToken: "access-1",
  refreshToken: "refresh-1",
  authorizationContext: USER.team_user,
}

const authentication = () => canva(OPTIONS).authentication

const revoke = async (
  credentials: Parameters<typeof refresh>[0] & { expiresAt?: Date },
  connectedAccountIds: string[] = []
) => authentication().revoke?.(CONTEXT, credentials, { connectedAccountIds })

const refresh = async (credentials: { accessToken: string; refreshToken?: string }) =>
  authentication().refresh(CONTEXT, credentials)

describe("Canva OAuth", () => {
  test("sends the user to Canva with PKCE, the scopes and the framework's state", () => {
    const url = new URL(
      String(
        authentication().authorizationUrl(AUTHORIZATION_CONTEXT, {
          state: "signed-state",
          codeChallenge: "challenge",
          codeChallengeMethod: "S256",
        })
      )
    )

    expect(url.origin + url.pathname).toBe("https://www.canva.com/api/oauth/authorize")
    expect(Object.fromEntries(url.searchParams)).toEqual({
      code_challenge: "challenge",
      code_challenge_method: "S256",
      scope: "design:meta:read design:content:read",
      response_type: "code",
      client_id: "client-id",
      state: "signed-state",
      redirect_uri: "https://api.sixb.test/callback",
    })
  })

  test("exchanges the code with the client's credentials and the PKCE verifier", async () => {
    const calls = recordFetch((call) => (call.method === "POST" ? json(TOKENS) : json(USER)))
    const before = Date.now()

    const credentials = await authentication().exchangeCode(AUTHORIZATION_CONTEXT, {
      code: "code-1",
      codeVerifier: "verifier",
    })

    const [call] = calls
    expect(call?.url.href).toBe("https://api.canva.com/rest/v1/oauth/token")
    expect(call?.method).toBe("POST")
    expect(call?.headers.get("authorization")).toBe(BASIC)
    expect(call?.headers.get("content-type")).toBe("application/x-www-form-urlencoded")
    expect(Object.fromEntries(call?.body as URLSearchParams)).toEqual({
      grant_type: "authorization_code",
      code: "code-1",
      code_verifier: "verifier",
      redirect_uri: "https://api.sixb.test/callback",
    })

    expect(credentials).toMatchObject({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      tokenType: "Bearer",
      scopes: ["design:meta:read", "design:content:read"],
    })
    expect(credentials.expiresAt?.getTime()).toBeGreaterThanOrEqual(before + 14_400_000)
  })

  test("records who gave the grant, read with the token Canva just issued", async () => {
    const calls = recordFetch((call) => (call.method === "POST" ? json(TOKENS) : json(USER)))

    const credentials = await authentication().exchangeCode(AUTHORIZATION_CONTEXT, {
      code: "code-1",
      codeVerifier: "verifier",
    })

    expect(credentials.authorizationContext).toEqual({ user_id: "user-1", team_id: "team-1" })
    expect(calls[1]?.url.href).toBe("https://api.canva.com/rest/v1/users/me")
    expect(calls[1]?.headers.get("authorization")).toBe("Bearer access-1")
  })

  test("fails the authorization when the grant's user cannot be read", async () => {
    recordFetch((call) =>
      call.method === "POST" ? json(TOKENS) : json({ code: "internal_error" }, 500, RETRY_NOW)
    )

    const error = await rejection(
      Promise.resolve(
        authentication().exchangeCode(AUTHORIZATION_CONTEXT, {
          code: "code-1",
          codeVerifier: "verifier",
        })
      )
    )

    expect((error as ConnectorOAuthError).kind).toBe("ambiguous")
  })

  test("refreshes with the single-use refresh token and returns the next one", async () => {
    const calls = recordFetch(() =>
      json({ ...TOKENS, access_token: "access-2", refresh_token: "refresh-2" })
    )

    const refreshed = await refresh({ accessToken: "access-1", refreshToken: "refresh-1" })

    expect(Object.fromEntries(calls[0]?.body as URLSearchParams)).toEqual({
      grant_type: "refresh_token",
      refresh_token: "refresh-1",
    })
    expect(refreshed).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2" })
  })

  // Core retries, fails closed or asks for a new authorization depending on this classification.
  test.each([
    [400, { code: "invalid_grant", message: "Invalid refresh token" }, "terminal"],
    [401, { error: "invalid_client", error_description: "Unknown client" }, "terminal"],
    [429, { code: "too_many_requests", message: "Too many refresh_token requests" }, "retryable"],
    [503, {}, "ambiguous"],
    // Without the next refresh token, the connection would die with this access token.
    [200, { access_token: "access-2", token_type: "bearer", expires_in: 14_400 }, "ambiguous"],
  ] as const)("classifies a token response of HTTP %i", async (status, body, kind) => {
    recordFetch(() => json(body, status))

    const error = await rejection(refresh({ accessToken: "access-1", refreshToken: "refresh-1" }))

    expect(error).toBeInstanceOf(ConnectorOAuthError)
    expect((error as ConnectorOAuthError).kind).toBe(kind)
  })

  test("reports what Canva said when it rejects a request", async () => {
    recordFetch(() => json({ code: "invalid_grant", message: "Invalid refresh token" }, 400))

    const error = await rejection(refresh({ accessToken: "access-1", refreshToken: "refresh-1" }))

    expect((error as Error).message).toBe(
      "[SixbCanva] OAuth request rejected (HTTP 400): invalid_grant: Invalid refresh token."
    )
  })

  test("leaves a lost response unresolved instead of replaying a single-use token", async () => {
    const calls = recordFetch(() => {
      throw new TypeError("socket closed")
    })

    const error = await rejection(refresh({ accessToken: "access-1", refreshToken: "refresh-1" }))

    expect((error as ConnectorOAuthError).kind).toBe("ambiguous")
    expect(calls).toHaveLength(1)
  })

  test("asks for a new authorization when there is no refresh token", async () => {
    const calls = recordFetch(() => json(TOKENS))

    const error = await rejection(refresh({ accessToken: "access-1" }))

    expect((error as ConnectorOAuthError).kind).toBe("terminal")
    expect(calls).toHaveLength(0)
  })

  test("withdraws the user's consent when no other connection relies on it", async () => {
    const calls = recordFetch(() => json({}))

    // Another user's connection does not share this user's consent.
    await revoke(GRANT, ["user-2:team-1"])

    expect(calls[0]?.url.href).toBe("https://api.canva.com/rest/v1/oauth/revoke")
    expect(calls[0]?.headers.get("authorization")).toBe(BASIC)
    expect(Object.fromEntries(calls[0]?.body as URLSearchParams)).toEqual({ token: "refresh-1" })
  })

  // Revoking a refresh token withdraws the consent every grant of that user shares.
  test.each([
    ["the same account", "user-1:team-1"],
    ["another team of the same user", "user-1:team-2"],
  ])("revokes only the access token while %s stays connected", async (_label, connected) => {
    const calls = recordFetch(() => json({}))

    await revoke(GRANT, [connected])

    expect(Object.fromEntries(calls[0]?.body as URLSearchParams)).toEqual({ token: "access-1" })
  })

  test("has nothing to revoke once that access token has expired", async () => {
    const calls = recordFetch(() => json({}))

    await revoke({ ...GRANT, expiresAt: new Date(Date.now() - 1_000) }, ["user-1:team-1"])

    expect(calls).toHaveLength(0)
  })

  test("treats a token Canva no longer knows as already revoked", async () => {
    recordFetch(() =>
      json(
        { code: "bad_request_params", message: "Token is neither an access or refresh token" },
        400
      )
    )

    await revoke(GRANT)
  })

  test("fails a revocation Canva rejects for another reason", async () => {
    recordFetch(() =>
      json({ code: "invalid_access_token", message: "Client secret is invalid" }, 401)
    )

    const error = await rejection(revoke(GRANT))

    expect((error as ConnectorOAuthError).kind).toBe("terminal")
  })
})
