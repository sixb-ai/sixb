import {
  type ConnectorContext,
  type ConnectorOAuth2Authentication,
  type ConnectorOAuthCredentials,
  ConnectorOAuthError,
} from "@sixb/core"
import type { ResolvedCanvaOptions } from "./options"
import type { CanvaTeamUserSummary } from "./types"
import { isRecord, type JsonObject, nonEmpty } from "./validation"

const AUTHORIZATION_URL = "https://www.canva.com/api/oauth/authorize"
const TOKEN_URL = "https://api.canva.com/rest/v1/oauth/token"
const REVOKE_URL = "https://api.canva.com/rest/v1/oauth/revoke"

/** How Canva answers the revocation of a token it no longer knows. */
const ALREADY_REVOKED = new Set(["bad_request_params", "invalid_grant"])

/** Reads who a freshly issued access token acts for. */
export type IdentifyCanvaUser = (
  context: ConnectorContext,
  accessToken: string
) => Promise<CanvaTeamUserSummary>

/**
 * Canva's authorization code flow with PKCE. The app authenticates to the token endpoints with
 * its client ID and secret, and every refresh token works once: Canva returns the next one with
 * each new access token.
 */
export function createCanvaOAuth(
  options: ResolvedCanvaOptions,
  identify: IdentifyCanvaUser
): ConnectorOAuth2Authentication {
  /** Never replayed: a lost response may have consumed the code or rotated the refresh token. */
  async function post(
    url: string,
    parameters: Record<string, string>,
    signal: AbortSignal
  ): Promise<{ status: number; body: unknown }> {
    signal.throwIfAborted()
    assertClient(options)

    const client = Buffer.from(`${options.clientId}:${options.clientSecret}`).toString("base64")

    let response: Response
    let body: unknown
    try {
      response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Basic ${client}`,
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams(parameters),
        signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs)]),
      })

      const text = await response.text()
      try {
        body = text ? JSON.parse(text) : undefined
      } catch {
        body = undefined
      }
    } catch (error) {
      throw new ConnectorOAuthError("ambiguous", "[SixbCanva] OAuth request outcome is unknown.", {
        cause: error,
      })
    }

    return { status: response.status, body }
  }

  async function exchange(
    parameters: Record<string, string>,
    signal: AbortSignal
  ): Promise<ConnectorOAuthCredentials> {
    const { status, body } = await post(TOKEN_URL, parameters, signal)
    if (status < 200 || status > 299) throw rejection(status, body)

    return normalizeCredentials(body)
  }

  return {
    type: "oauth2",
    pkce: "S256",

    authorizationUrl(context, input) {
      assertClient(options)

      if (!input.codeChallenge || input.codeChallengeMethod !== "S256")
        throw new Error("[SixbCanva] PKCE S256 is required.")

      const url = new URL(AUTHORIZATION_URL)
      url.search = new URLSearchParams({
        code_challenge: input.codeChallenge,
        code_challenge_method: "S256",
        scope: options.scopes.join(" "),
        response_type: "code",
        client_id: options.clientId,
        state: input.state,
        redirect_uri: context.redirectUri,
      }).toString()

      return url
    },

    async exchangeCode(context, input) {
      const credentials = await exchange(
        {
          grant_type: "authorization_code",
          code: nonEmpty(input.code, "authorization code"),
          code_verifier: nonEmpty(input.codeVerifier, "PKCE verifier"),
          redirect_uri: context.redirectUri,
        },
        context.signal
      )

      // Kept with the grant: revoking it later depends on who gave it.
      let user: CanvaTeamUserSummary
      try {
        user = await identify(context, credentials.accessToken)
      } catch (error) {
        throw new ConnectorOAuthError(
          "ambiguous",
          "[SixbCanva] Canva issued tokens, but the user they act for could not be read.",
          { cause: error }
        )
      }

      return {
        ...credentials,
        authorizationContext: { user_id: user.user_id, team_id: user.team_id },
      }
    },

    async refresh(context, current) {
      if (!current.refreshToken)
        throw new ConnectorOAuthError(
          "terminal",
          "[SixbCanva] Reauthorization required: missing refresh token."
        )

      return exchange(
        { grant_type: "refresh_token", refresh_token: current.refreshToken },
        context.signal
      )
    },

    /**
     * Canva keeps one consent per user and app, and revoking a refresh token withdraws it: every
     * grant that user gave the app stops working, not only this one. Sixb revokes an authorization
     * once a newer one replaces it, so withdrawing the consent then would end the new connection.
     *
     * While another connection of the same user remains, only this grant's access token is
     * revoked. Its refresh token has no narrower revocation; Sixb deletes its copy.
     */
    async revoke(context, current, revocation) {
      const user = grantUser(current)
      const connected = revocation?.connectedAccountIds ?? []
      const consentStillUsed = !user || connected.some((id) => accountUser(id) === user.user_id)

      // An expired access token is already dead: nothing is left to revoke.
      if (consentStillUsed && hasExpired(current)) return

      const token = consentStillUsed
        ? current.accessToken
        : (current.refreshToken ?? current.accessToken)

      const { status, body } = await post(REVOKE_URL, { token }, context.signal)

      if (status >= 200 && status <= 299) return
      if (status === 400 && isRecord(body) && ALREADY_REVOKED.has(String(body.code))) return

      throw rejection(status, body)
    },
  }
}

/** Retryable: an absent client leaves every grant intact, so none needs reauthorization. */
function assertClient(options: ResolvedCanvaOptions): void {
  for (const field of ["clientId", "clientSecret"] as const) {
    if (!options[field]?.trim())
      throw new ConnectorOAuthError("retryable", `[SixbCanva] ${field} must not be empty.`)
  }
}

/** A Canva grant acts for one user in one team; that pair names the account in Sixb. */
export function accountId(user: CanvaTeamUserSummary): string {
  return `${user.user_id}:${user.team_id}`
}

function accountUser(id: string): string | undefined {
  return id.split(":")[0]
}

/** The user recorded when the grant was issued. */
export function grantUser(
  credentials: ConnectorOAuthCredentials
): CanvaTeamUserSummary | undefined {
  const { user_id, team_id } = credentials.authorizationContext ?? {}

  return typeof user_id === "string" && typeof team_id === "string"
    ? { user_id, team_id }
    : undefined
}

function hasExpired(credentials: ConnectorOAuthCredentials): boolean {
  return credentials.expiresAt !== undefined && credentials.expiresAt.getTime() <= Date.now()
}

function rejection(status: number, body: unknown): ConnectorOAuthError {
  const kind = status === 429 ? "retryable" : status >= 500 ? "ambiguous" : "terminal"

  return new ConnectorOAuthError(
    kind,
    `[SixbCanva] OAuth request rejected (HTTP ${status})${providerDetail(body)}.`
  )
}

/** Canva describes OAuth failures as `code`/`message` or as `error`/`error_description`. */
function providerDetail(body: unknown): string {
  if (!isRecord(body)) return ""

  const code = body.code ?? body.error
  const message = body.message ?? body.error_description
  const detail = [code, message].filter((part) => typeof part === "string" && part).join(": ")

  return detail ? `: ${detail}` : ""
}

function normalizeCredentials(body: unknown): ConnectorOAuthCredentials {
  if (!isValidTokenResponse(body))
    throw new ConnectorOAuthError("ambiguous", "[SixbCanva] Invalid OAuth token response.")

  const expiresAt = new Date(Date.now() + body.expires_in * 1000)
  if (!Number.isFinite(expiresAt.getTime()))
    throw new ConnectorOAuthError("ambiguous", "[SixbCanva] Invalid OAuth expiry.")

  const scopes = body.scope?.split(/\s+/).filter(Boolean)

  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    tokenType: "Bearer",
    expiresAt,
    ...(scopes?.length ? { scopes } : {}),
  }
}

interface TokenResponse extends JsonObject {
  access_token: string
  refresh_token: string
  expires_in: number
  scope?: string
}

function isValidTokenResponse(body: unknown): body is TokenResponse {
  return (
    isRecord(body) &&
    typeof body.access_token === "string" &&
    !!body.access_token.trim() &&
    typeof body.refresh_token === "string" &&
    !!body.refresh_token.trim() &&
    typeof body.token_type === "string" &&
    body.token_type.toLowerCase() === "bearer" &&
    typeof body.expires_in === "number" &&
    Number.isFinite(body.expires_in) &&
    body.expires_in > 0 &&
    (body.scope === undefined || typeof body.scope === "string")
  )
}
