import { AgentExecutionLostError } from "@sixb/core/internal/agents"
import type { AgentRunRecord } from "@sixb/core/storage"
import { shouldRetryAgentPreparation } from "./delivery-policy"

// What every run the worker runs shares, a turn's and a child's: its fate, and how its preparation
// retries.

/** How long a run whose preparation keeps failing waits between tries, past the quick ones. */
export const PRESTART_RETRY_BACKOFF_MS = 5_000
/** A run's own preparation retries quickly first, so a storage blip does not delay the answer. */
export const PREPARATION_RETRY_BACKOFF_MS = [250, 1_000, PRESTART_RETRY_BACKOFF_MS] as const

export function isTerminalRun(run: AgentRunRecord): boolean {
  return run.status !== "queued" && run.status !== "running"
}

/** Waits `ms`, or until `signal` aborts. With `ms` not finite, only for the abort. */
export async function waitForAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return
  await new Promise<void>((resolve) => {
    // A timer clamps what it cannot hold to 1 ms: Infinity would end the wait at once.
    const timer = Number.isFinite(ms) ? setTimeout(finish, ms) : undefined
    function finish(): void {
      clearTimeout(timer)
      signal.removeEventListener("abort", finish)
      resolve()
    }
    signal.addEventListener("abort", finish, { once: true })
  })
}

/**
 * Preparation calls no model and no tool, so a dependency failure is retried here, under the claim
 * that holds the run. A run left running is ended as interrupted, never claimed again.
 */
export async function retryPreparationInPlace<T>(
  attempt: number,
  signal: AbortSignal,
  prepare: () => Promise<T>
): Promise<T> {
  for (let retry = 0; ; retry += 1) {
    try {
      return await prepare()
    } catch (error) {
      if (
        signal.aborted ||
        error instanceof AgentExecutionLostError ||
        !shouldRetryAgentPreparation(error, attempt + retry)
      ) {
        throw error
      }
    }
    const backoffMs = PREPARATION_RETRY_BACKOFF_MS[retry] ?? PRESTART_RETRY_BACKOFF_MS
    await waitForAbort(backoffMs, signal)
    signal.throwIfAborted()
  }
}
