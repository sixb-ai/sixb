import {
  type ConnectorContext,
  type ConnectorOAuth2Authentication,
  type ConnectorOAuthCredentials,
  ConnectorOAuthError,
} from "@sixb/core"
import type { ResolvedProcoreOptions } from "../options"
import { nonEmpty } from "../validation"
import {
  connectTokenEndpoint,
  isSuccess,
  issuedToken,
  oauthFailure,
  type TokenEndpoint,
  type TokenEndpointAnswer,
} from "./token-endpoint"

/**
 * Procore's authorization code grant. Procore documents no PKCE. Every refresh token works once:
 * Procore returns the next one with each new access token.
 */
export function createProcoreOAuth(options: ResolvedProcoreOptions): ConnectorOAuth2Authentication {
  function credentials() {
    return {
      client_id: nonEmpty(options.credentials.clientId, "clientId"),
      client_secret: nonEmpty(options.credentials.clientSecret, "clientSecret"),
    }
  }

  /** Never replayed: a lost answer may have spent the code or rotated the refresh token. */
  async function post(
    context: ConnectorContext,
    path: Parameters<TokenEndpoint>[0],
    form: Record<string, string>
  ): Promise<TokenEndpointAnswer> {
    context.signal.throwIfAborted()

    const endpoint = await connectTokenEndpoint(context, options, 0)
    try {
      return await endpoint(path, form, context.signal)
    } catch (error) {
      throw new ConnectorOAuthError(
        "ambiguous",
        "[SixbProcore] OAuth request outcome is unknown.",
        {
          cause: error,
        }
      )
    }
  }

  async function exchange(
    context: ConnectorContext,
    form: Record<string, string>
  ): Promise<ConnectorOAuthCredentials> {
    const answer = await post(context, "oauth/token", { ...form, ...credentials() })
    if (!isSuccess(answer.status)) throw rejection(answer)

    const token = issuedToken(answer.body)
    if (!token?.refreshToken)
      throw new ConnectorOAuthError("ambiguous", "[SixbProcore] Invalid OAuth token response.")

    return { ...token, tokenType: "Bearer" }
  }

  return {
    type: "oauth2",
    pkce: "disabled",

    authorizationUrl(context, input) {
      const url = new URL("oauth/authorize", options.environment.login)
      url.search = new URLSearchParams({
        client_id: nonEmpty(options.credentials.clientId, "clientId"),
        response_type: "code",
        redirect_uri: context.redirectUri,
        state: input.state,
      }).toString()

      return url
    },

    async exchangeCode(context, input) {
      const credentials = await exchange(context, {
        grant_type: "authorization_code",
        code: nonEmpty(input.code, "authorization code"),
        redirect_uri: context.redirectUri,
      })

      // Procore's refresh request names the redirect URI too, which only this request knows.
      return { ...credentials, authorizationContext: { redirect_uri: context.redirectUri } }
    },

    async refresh(context, current) {
      if (!current.refreshToken)
        throw new ConnectorOAuthError(
          "terminal",
          "[SixbProcore] Reauthorization required: missing refresh token."
        )

      const redirectUri = current.authorizationContext?.redirect_uri

      return exchange(context, {
        grant_type: "refresh_token",
        refresh_token: current.refreshToken,
        ...(typeof redirectUri === "string" ? { redirect_uri: redirectUri } : {}),
      })
    },

    /**
     * Revoking the access token revokes its refresh token too. Procore answers 200 for a token it
     * no longer knows.
     */
    async revoke(context, current) {
      const answer = await post(context, "oauth/revoke", {
        token: current.accessToken,
        ...credentials(),
      })

      if (!isSuccess(answer.status)) throw rejection(answer)
    },
  }
}

function rejection(answer: TokenEndpointAnswer): ConnectorOAuthError {
  const kind = answer.status === 429 ? "retryable" : answer.status >= 500 ? "ambiguous" : "terminal"

  return new ConnectorOAuthError(
    kind,
    `[SixbProcore] OAuth request rejected (${oauthFailure(answer)}).`
  )
}
