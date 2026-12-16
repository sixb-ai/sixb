import { ModelProviderError } from "./errors"

const MIN_RATE_LIMIT_DELAY_MS = 1_000
const MAX_RATE_LIMIT_DELAY_MS = 5 * 60_000

/** A 429 is answered before any work is done, so sending the same call again never bills twice. */
export function isRateLimited(error: unknown): error is ModelProviderError {
  return error instanceof ModelProviderError && error.status === 429
}

/**
 * How long to wait before sending a refused call again: at least the provider's retry-after and
 * `wantedMs`, at most five minutes, so a call goes out soon after the limit passes. Jitter spreads
 * calls refused together.
 */
export function rateLimitDelayMs(error: ModelProviderError, wantedMs: number): number {
  const wait = Math.max(MIN_RATE_LIMIT_DELAY_MS, error.retryAfterMs ?? 0, wantedMs)
  return Math.min(wait, MAX_RATE_LIMIT_DELAY_MS) * (1 + Math.random() / 2)
}
