import { type BackoffPolicy, backoffDelay } from "@sixb/core/internal/workers"

/** A projection's run keeps its progress, so it can wait longer than a run that starts over. */
const RETRY_BACKOFF: BackoffPolicy = { initialMs: 1_000, maxMs: 5 * 60_000 }

/**
 * How long a telemetry batch waits for one missing object before the run fails.
 *
 * Measured from `run.missingTarget.firstSeenAt` — the first delivery that found *this* object
 * missing at *this* batch — and not from `run.startedAt`, which is when the run began: a batched
 * projection commits for minutes before reaching the batch that cannot, so a window anchored
 * there gave a long run no grace at all on its first missing target.
 *
 * Any committed batch clears the wait, and a different object at the same batch starts a new one,
 * which is progress by definition: the batch fails on its first missing object, so the object
 * only changes once the previous one exists.
 */
export const MISSING_TARGET_GRACE_MS = 2 * 60_000

/**
 * How long a run waits after its `attempt` failed. Deterministic per-run jitter keeps runs that
 * failed together from retrying together, while keeping tests reproducible.
 */
export function projectionRetryDelayMs(input: {
  readonly runId: string
  readonly attempt: number
}): number {
  const attempt = Number.isSafeInteger(input.attempt) ? Math.max(1, input.attempt) : 1
  const ceiling = backoffDelay(attempt - 1, RETRY_BACKOFF)
  const jitter = 0.5 + stableFraction(`${input.runId}:${attempt}`) * 0.5
  return Math.max(1, Math.floor(ceiling * jitter))
}

function stableFraction(value: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) / 0xffffffff
}
