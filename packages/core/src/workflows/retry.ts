import { isSixbError } from "../errors/internal"
import { ActionRunFailedError } from "../objects/action/errors"
import { backoffDelay } from "../shared/backoff"
import { WorkflowStepError } from "./errors"
import type { StepDefinition, WorkflowStepRetryPolicy } from "./types"

/** What a step gets without a `retry` policy: 3 attempts, 2 s then 8 s apart, at most 5 minutes. */
export const STEP_RETRY_DEFAULTS: Required<WorkflowStepRetryPolicy> = Object.freeze({
  attempts: 3,
  backoffMs: 2_000,
  maxBackoffMs: 5 * 60_000,
})

/** Each wait between attempts is this many times the one before. */
const STEP_BACKOFF_FACTOR = 4

/** How deep a step error's causes are read before it is taken as retryable. */
const CAUSE_DEPTH = 8

export function resolveStepRetryPolicy(step: StepDefinition): Required<WorkflowStepRetryPolicy> {
  return { ...STEP_RETRY_DEFAULTS, ...step.retry }
}

/**
 * How long a step waits after attempt `failedAttempt` failed: the policy's delay for it, less up
 * to half at random, so steps a provider failed together do not come back together.
 */
export function stepRetryDelayMs(
  policy: Required<WorkflowStepRetryPolicy>,
  failedAttempt: number,
  random: () => number = Math.random
): number {
  const nominal = backoffDelay(failedAttempt - 1, {
    initialMs: policy.backoffMs,
    maxMs: policy.maxBackoffMs,
    factor: STEP_BACKOFF_FACTOR,
  })

  return Math.round(nominal / 2 + (random() * nominal) / 2)
}

/**
 * Whether another attempt of a step can help, read from its error and that error's causes,
 * outermost first. The first that decides wins: a `WorkflowStepError` that says `retryable`, a Sixb
 * error its code marks non-retryable, or a failed action run whose failure is non-retryable (an
 * `action.timeout` may have landed its writeback). Anything else is retried.
 */
export function isRetryableStepError(error: unknown): boolean {
  const seen = new Set<object>()
  let current: unknown = error

  while (typeof current === "object" && current !== null && !seen.has(current)) {
    if (seen.size === CAUSE_DEPTH) break
    seen.add(current)

    if (current instanceof WorkflowStepError && current.retryable !== undefined) {
      return current.retryable
    }
    if (isSixbError(current) && !current.retryable) return false
    if (current instanceof ActionRunFailedError && !current.error.retryable) return false

    current = Object.getOwnPropertyDescriptor(current, "cause")?.value
  }

  return true
}
