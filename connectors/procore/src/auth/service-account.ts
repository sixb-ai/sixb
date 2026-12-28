import type { ConnectorAccessToken, ConnectorContext, ConnectorTokenSource } from "@sixb/core"
import type { ResolvedProcoreOptions } from "../options"
import { nonEmpty } from "../validation"
import {
  connectTokenEndpoint,
  type IssuedToken,
  isSuccess,
  issuedToken,
  oauthFailure,
} from "./token-endpoint"

/** A token is renewed this long before it expires, so that no request carries a dying one. */
const EXPIRY_MARGIN_MS = 60_000

/**
 * Tokens of the app's service account, from the client credentials grant. One token serves every
 * request until it nears its expiry or Procore rejects it; concurrent requests share one renewal.
 */
export async function serviceAccountTokens(
  context: ConnectorContext,
  options: ResolvedProcoreOptions
): Promise<ConnectorTokenSource> {
  const clientId = nonEmpty(options.credentials.clientId, "clientId")
  const clientSecret = nonEmpty(options.credentials.clientSecret, "clientSecret")
  const post = await connectTokenEndpoint(context, options, options.maxRetries)

  let current: IssuedToken | undefined
  let renewal: Promise<IssuedToken> | undefined

  async function issue(): Promise<IssuedToken> {
    const answer = await post("oauth/token", {
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
    })

    const token = isSuccess(answer.status) ? issuedToken(answer.body) : undefined
    if (!token)
      throw new Error(
        `[SixbProcore] The service account could not sign in (${oauthFailure(answer)}). Check the ` +
          "app's client ID and secret, and that a company administrator installed the app."
      )

    return token
  }

  function renew(): Promise<IssuedToken> {
    renewal ??= issue()
      .then((token) => {
        current = token
        return token
      })
      .finally(() => {
        renewal = undefined
      })

    return renewal
  }

  return {
    async get(): Promise<ConnectorAccessToken> {
      const usable = current && current.expiresAt.getTime() - EXPIRY_MARGIN_MS > Date.now()
      const token = usable && current ? current : await renew()

      return {
        accessToken: token.accessToken,
        tokenType: "Bearer",
        invalidate() {
          if (current === token) current = undefined
        },
      }
    },
  }
}
