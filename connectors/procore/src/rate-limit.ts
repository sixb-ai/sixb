import { parseRetryAfter, type RestRetryContext, type RestRetryPolicy } from "@sixb/connector-rest"

/** Procore's spike limit counts requests over 10 seconds. */
const SPIKE_WINDOW_MS = 10_000

/**
 * The longest wait the connector sits through. The hourly limit can take up to an hour to reset:
 * the request then fails with `retryAfterMs`, for the caller to schedule.
 */
export const MAX_RATE_LIMIT_WAIT_MS = 60_000

/**
 * How long Procore asks to wait after this answer. A 429 carries no `Retry-After`: the wait runs
 * to `X-Rate-Limit-Reset`, measured from the answer's own `Date` so that clock drift cannot skew
 * it. A 503 means heavy load, and carries `Retry-After`.
 */
export function rateLimitWaitMs(status: number, headers: Headers): number | undefined {
  if (status === 503) return parseRetryAfter(headers.get("retry-after")) ?? undefined
  if (status === 429) return untilReset(headers) ?? SPIKE_WINDOW_MS

  return headers.get("x-rate-limit-remaining") === "0" ? untilReset(headers) : undefined
}

function untilReset(headers: Headers): number | undefined {
  const reset = Number(headers.get("x-rate-limit-reset"))
  if (!headers.has("x-rate-limit-reset") || !Number.isFinite(reset)) return undefined

  const now = Date.parse(headers.get("date") ?? "") || Date.now()

  return Math.max(0, reset * 1000 - now)
}

/** Once a window is spent, the requests that share its count wait for it to reset. */
export interface RateLimitPause {
  /** How long until the spent window resets; 0 when it is not spent. */
  remainingMs(): number
  /** Waits for the window to reset, with up to a second of jitter. */
  wait(signal: AbortSignal): Promise<void>
  /** Reads the rate limit headers of an answer. */
  observe(response: Response): void
}

function createRateLimitPause(): RateLimitPause {
  let pausedUntil = 0

  const pause: RateLimitPause = {
    remainingMs() {
      return Math.max(0, pausedUntil - Date.now())
    },

    async wait(signal) {
      const ms = pause.remainingMs()

      // Jitter keeps the requests held by one window from all leaving at its reset.
      if (ms > 0) await sleep(ms + Math.random() * 1000, signal)
    },

    observe(response) {
      const ms = rateLimitWaitMs(response.status, response.headers)
      if (ms === undefined || response.status === 503) return

      pausedUntil = Math.max(pausedUntil, Date.now() + ms)
    },
  }

  return pause
}

/**
 * Procore counts a user's requests across every company, and a service account's company by
 * company: `perCompany` keeps one pause per `Procore-Company-Id`.
 */
export function createRateLimitPauses(
  perCompany: boolean
): (companyId: string | null) => RateLimitPause {
  const pauses = new Map<string | null, RateLimitPause>()

  return (companyId) => {
    const key = perCompany ? companyId : null
    let pause = pauses.get(key)

    if (!pause) {
      pause = createRateLimitPause()
      pauses.set(key, pause)
    }

    return pause
  }
}

/**
 * Reads are retried after a network error, a 429 or a 5xx. A write is retried only after a 429,
 * which Procore answers without processing the request: any other failure may have written.
 */
export function procoreRetryPolicy(
  maxRetries: number,
  pauseFor: (context: RestRetryContext) => RateLimitPause
): RestRetryPolicy {
  return {
    maxRetries,

    shouldRetry(context) {
      if (context.response) pauseFor(context).observe(context.response)

      const status = context.response?.status
      if (status === 429) return waitMs(context) <= MAX_RATE_LIMIT_WAIT_MS
      if (!context.idempotent) return false
      if (context.error) return true

      return status !== undefined && status >= 500 && waitMs(context) <= MAX_RATE_LIMIT_WAIT_MS
    },

    delayMs(context) {
      const ms = waitMs(context)

      return context.response?.status === 429 ? ms + Math.random() * 1000 : ms
    },
  }
}

/** What Procore asks for, or else a backoff doubling from one second up to 30. */
function waitMs(context: RestRetryContext): number {
  const response = context.response
  const asked = response ? rateLimitWaitMs(response.status, response.headers) : undefined

  return asked ?? Math.min(1000 * 2 ** context.attempt, 30_000)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)

    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason)
    }

    signal.addEventListener("abort", onAbort, { once: true })
  })
}
