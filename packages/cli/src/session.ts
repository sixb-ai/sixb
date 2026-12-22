/**
 * Zero-dependency device login and session refresh for the Sixb CLI.
 * Speaks directly to `/api/auth/*` over `fetch`, so it runs identically on Bun and Node.
 */

import { CliError, EXIT_API, fail } from "./output"

export interface SixbSessionTokens {
  readonly accessToken: string
  readonly refreshToken: string
  /** ISO timestamp when the access token expires. */
  readonly accessExpiresAt: string
}

export interface SixbSessionStore {
  load(): Promise<SixbSessionTokens | null> | SixbSessionTokens | null
  save(tokens: SixbSessionTokens): Promise<void> | void
  clear(): Promise<void> | void
  /**
   * Runs `work` while nothing else sharing this session does, in this process or another. Fails
   * when its turn has not come after `waitMs`.
   */
  exclusive<T>(work: () => Promise<T>, waitMs?: number): Promise<T>
}

export class SixbSessionEndedError extends Error {
  override readonly name = "SixbSessionEndedError"
}

export interface SixbDeviceLogin {
  readonly userCode: string
  readonly verificationUriComplete: string
  complete(): Promise<SixbSessionTokens>
}

const REFRESH_MARGIN_MS = 60_000
/** How long the API has to answer a refresh, which other commands wait for. */
const REFRESH_TIMEOUT_MS = 20_000
/**
 * How long a command waits for a new token in all, its turn included: when the API stops
 * answering, commands that wait together give up together rather than one after another.
 */
const RENEWAL_TIMEOUT_MS = 40_000

export function normalizeApiUrl(value: string): string {
  const trimmed = value.trim()
  if (trimmed.startsWith("unix:")) {
    const socketPath = trimmed.slice("unix:".length)
    if (!socketPath) {
      fail(`Invalid API URL '${value}'. Use a full http(s) URL or unix:<path>.`)
    }
    return trimmed
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    fail(`Invalid API URL '${value}'. Use a full http(s) URL.`)
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    fail(`Invalid API URL '${value}'. Use a full http(s) URL.`)
  }
  const pathname = url.pathname.replace(/\/+$/, "").replace(/\/api$/, "")
  return `${url.origin}${pathname}`
}

export async function startDeviceLogin(options: {
  readonly baseUrl: string
  readonly clientName: string
}): Promise<SixbDeviceLogin> {
  const baseUrl = normalizeApiUrl(options.baseUrl)
  const response = await postJson(baseUrl, "/api/auth/device-authorizations", {
    clientName: options.clientName,
  })
  if (!response.ok) throw await responseError(response, "start device login")

  const body = asRecord(await response.json())
  const deviceCode = nonblank(body.deviceCode)
  const userCode = nonblank(body.userCode)
  const verificationUriComplete = nonblank(body.verificationUriComplete)
  const expiresAt = nonblank(body.expiresAt)
  const interval = body.interval
  if (
    !deviceCode ||
    !userCode ||
    !verificationUriComplete ||
    !expiresAt ||
    !Number.isFinite(Date.parse(expiresAt)) ||
    typeof interval !== "number" ||
    !Number.isFinite(interval)
  ) {
    throw apiFailure(
      "The Sixb API returned an invalid device login response.",
      "invalid_api_response"
    )
  }
  if (new URL(verificationUriComplete).origin !== new URL(baseUrl).origin) {
    throw apiFailure("The device login page is not on the Sixb API origin.", "invalid_api_response")
  }

  const intervalMs = Math.max(1, Math.min(10, interval)) * 1000
  return {
    userCode,
    verificationUriComplete,
    async complete() {
      while (Date.now() < Date.parse(expiresAt)) {
        const poll = await postJson(baseUrl, "/api/auth/device-authorizations/token", {
          deviceCode,
        })
        if (!poll.ok) throw await responseError(poll, "complete device login")
        const result = asRecord(await poll.json())
        if (result.status === "approved") return parseSessionTokens(result)
        if (result.status === "denied") throw apiFailure("Device login was denied.", "login_failed")
        if (result.status === "expired") break
        if (result.status !== "pending") {
          throw apiFailure(
            "The Sixb API returned an unknown device login status.",
            "invalid_api_response"
          )
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs))
      }
      throw apiFailure("Device login expired. Start it again.", "login_failed")
    },
  }
}

export async function getSessionAccessToken(options: {
  readonly baseUrl: string
  readonly store: SixbSessionStore
}): Promise<string | null> {
  const tokens = await options.store.load()
  if (!tokens) return null
  const remainingMs = Date.parse(tokens.accessExpiresAt) - Date.now()
  if (remainingMs > REFRESH_MARGIN_MS) return tokens.accessToken
  try {
    return await renewSessionAccessToken({ ...options, replacing: tokens.accessToken })
  } catch (error) {
    if (!(error instanceof SixbSessionEndedError) && remainingMs > 0) return tokens.accessToken
    throw error
  }
}

export async function signOutSession(options: {
  readonly baseUrl: string
  readonly store: SixbSessionStore
}): Promise<void> {
  let accessToken: string | null = null
  try {
    accessToken = await getSessionAccessToken(options)
  } catch (error) {
    if (error instanceof SixbSessionEndedError) return
  }
  const baseUrl = normalizeApiUrl(options.baseUrl)
  if (accessToken) {
    const response = await fetch(`${baseUrl}/api/auth/sign-out`, {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}` },
    })
    if (!response.ok && response.status !== 401) {
      throw await responseError(response, "sign out")
    }
  }
  await options.store.clear()
}

/**
 * An access token in place of `replacing`, which expires or was refused. A refresh token works
 * once, and each refresh retires the access token before it, so commands sharing the session
 * refresh one at a time: the first does, and the others find the tokens it saved.
 */
export async function renewSessionAccessToken(options: {
  readonly baseUrl: string
  readonly store: SixbSessionStore
  readonly replacing: string
}): Promise<string> {
  const { store } = options
  const giveUpAt = performance.now() + RENEWAL_TIMEOUT_MS
  return store.exclusive(async () => {
    const current = await store.load()
    if (!current) throw sessionEnded()
    if (current.accessToken !== options.replacing) return current.accessToken

    const timeoutMs = Math.min(REFRESH_TIMEOUT_MS, giveUpAt - performance.now())
    if (timeoutMs <= 0) throw new Error("The API took too long to refresh the session.")
    const response = await postJson(
      normalizeApiUrl(options.baseUrl),
      "/api/auth/refresh",
      { refreshToken: current.refreshToken },
      AbortSignal.timeout(Math.ceil(timeoutMs))
    )
    if (response.status === 401) {
      // A `sixb` from before refreshes were exclusive may have refreshed it meanwhile.
      const latest = await store.load()
      if (latest && latest.accessToken !== current.accessToken) return latest.accessToken
      await store.clear()
      throw sessionEnded()
    }
    if (!response.ok) throw await responseError(response, "refresh the session")

    const next = parseSessionTokens(asRecord(await response.json()))
    await store.save(next)
    return next.accessToken
  }, RENEWAL_TIMEOUT_MS)
}

function sessionEnded(): SixbSessionEndedError {
  return new SixbSessionEndedError("The session has ended. Sign in again.")
}

async function postJson(
  baseUrl: string,
  path: string,
  body: unknown,
  signal?: AbortSignal
): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  })
}

function parseSessionTokens(record: Readonly<Record<string, unknown>>): SixbSessionTokens {
  const accessToken = nonblank(record.accessToken)
  const refreshToken = nonblank(record.refreshToken)
  const rawExpiresAt = nonblank(record.accessExpiresAt)
  const expiresIn = record.expiresIn
  const accessExpiresAt =
    rawExpiresAt && !Number.isNaN(Date.parse(rawExpiresAt))
      ? rawExpiresAt
      : typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0
        ? new Date(Date.now() + expiresIn * 1000).toISOString()
        : undefined
  if (!accessToken || !refreshToken || !accessExpiresAt) {
    throw apiFailure("The Sixb API returned invalid session tokens.", "invalid_api_response")
  }
  return { accessToken, refreshToken, accessExpiresAt }
}

function apiFailure(message: string, code: string, status?: number): CliError {
  return new CliError({ code, ...(status === undefined ? {} : { status }), message }, EXIT_API)
}

async function responseError(response: Response, action: string): Promise<CliError> {
  const text = await response.text().catch(() => "")
  try {
    const parsed = asRecord(JSON.parse(text))
    if (typeof parsed.error === "string" && parsed.error) {
      return apiFailure(`Failed to ${action}: ${parsed.error}`, "api_error", response.status)
    }
  } catch {}
  return apiFailure(`Failed to ${action} (HTTP ${response.status}).`, "api_error", response.status)
}

function nonblank(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
