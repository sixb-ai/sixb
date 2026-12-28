import { readResponseBody, rest } from "@sixb/connector-rest"
import type { ConnectorContext } from "@sixb/core"
import type { ResolvedProcoreOptions } from "../options"
import { isRecord } from "../validation"

export interface TokenEndpointAnswer {
  status: number
  body: unknown
}

/** Posts a form to Procore's sign-in host, as its OAuth endpoints expect. */
export type TokenEndpoint = (
  path: "oauth/token" | "oauth/revoke",
  form: Record<string, string>,
  signal?: AbortSignal
) => Promise<TokenEndpointAnswer>

/**
 * `retries` replays a request after a network error, a 429 or a 5xx. Only the client credentials
 * grant may be replayed: an authorization code and a refresh token each work once.
 */
export async function connectTokenEndpoint(
  context: ConnectorContext,
  options: ResolvedProcoreOptions,
  retries: number
): Promise<TokenEndpoint> {
  const login = await rest({
    baseUrl: options.environment.login,
    timeoutMs: options.timeoutMs,
    retry: { maxRetries: retries },
  }).connect(context)

  return async (path, form, signal) => {
    const response = await login.post(
      path,
      new URLSearchParams(form),
      { signal, headers: { Accept: "application/json" } },
      { idempotent: retries > 0 }
    )

    return { status: response.status, body: await readResponseBody(response) }
  }
}

export interface IssuedToken {
  accessToken: string
  refreshToken?: string
  expiresAt: Date
}

/**
 * Procore answers `access_token`, `token_type: "bearer"`, `expires_in` (5,400 seconds) and
 * `created_at`, with a `refresh_token` for the authorization code grant.
 */
export function issuedToken(body: unknown): IssuedToken | undefined {
  if (!isRecord(body)) return undefined

  const { access_token, refresh_token, token_type, expires_in } = body

  const valid =
    typeof access_token === "string" &&
    access_token.trim() !== "" &&
    typeof token_type === "string" &&
    token_type.toLowerCase() === "bearer" &&
    typeof expires_in === "number" &&
    Number.isFinite(expires_in) &&
    expires_in > 0 &&
    (refresh_token === undefined || (typeof refresh_token === "string" && refresh_token !== ""))

  if (!valid) return undefined

  return {
    accessToken: access_token,
    ...(refresh_token ? { refreshToken: refresh_token } : {}),
    expiresAt: new Date(Date.now() + expires_in * 1000),
  }
}

/** Procore describes an OAuth failure as `error` and `error_description`. */
export function oauthFailure(answer: TokenEndpointAnswer): string {
  const { status, body } = answer
  const parts = isRecord(body) ? [body.error, body.error_description] : []
  const detail = parts.filter((part) => typeof part === "string" && part).join(": ")

  return `HTTP ${status}${detail ? `: ${detail}` : ""}`
}

export function isSuccess(status: number): boolean {
  return status >= 200 && status <= 299
}
