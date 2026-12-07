import { waitUnlessAborted } from "../shared/backoff"

/** How long a worker with free slots waits before it looks again, when it found nothing ready. */
const IDLE_MS = 1_000
const MAX_CONSECUTIVE_CLAIM_FAILURES = 5

/** Ends a claim loop's idle wait early: when a claim it held ends, or when work is queued. */
export class ClaimWake {
  private controller = new AbortController()

  get signal(): AbortSignal {
    return this.controller.signal
  }

  wake(): void {
    this.controller.abort()
    this.controller = new AbortController()
  }
}

export interface ClaimLoopInput<T> {
  /** Claims held at once. */
  readonly slots: number
  /** Stops the loop's claims: the worker's stop, or its drain. */
  readonly claiming: AbortSignal
  /** What one claim takes, as an error names it: "a run". */
  readonly what: string
  /** Wakes the idle wait from outside too, as the agent worker does when a turn is queued. */
  readonly wake?: ClaimWake
  /** Takes one ready item from its table, or finds none. */
  claim(): Promise<T | null>
  /** Runs what a claim took, sent at `claimedAt` on this process's clock, and lets it go. */
  hold(taken: T, claimedAt: number): Promise<void>
}

/**
 * Claims while a slot is free, and holds each claim in its slot. With nothing ready it waits a
 * second, or until it is woken: a claim it held ended, which may have left another ready, or
 * `wake` was. It returns once `claiming` aborts and every claim it held has ended, and throws
 * after five claims in a row fail.
 */
export async function claimLoop<T>(input: ClaimLoopInput<T>): Promise<void> {
  const { claiming } = input
  const wake = input.wake ?? new ClaimWake()
  const inFlight = new Set<Promise<void>>()
  let failures = 0

  try {
    while (!claiming.aborted) {
      if (inFlight.size >= input.slots) {
        await Promise.race(inFlight)
        continue
      }

      const claimedAt = Date.now()
      let taken: T | null
      try {
        taken = await input.claim()
        failures = 0
      } catch (error) {
        failures += 1
        if (failures >= MAX_CONSECUTIVE_CLAIM_FAILURES) {
          throw new Error(
            `[SixbWorker] Claiming ${input.what} failed ${MAX_CONSECUTIVE_CLAIM_FAILURES} consecutive times.`,
            { cause: error }
          )
        }
        await waitUnlessAborted(IDLE_MS, claiming)
        continue
      }

      if (taken === null) {
        await waitUnlessAborted(IDLE_MS, AbortSignal.any([claiming, wake.signal]))
        continue
      }

      const holding = input.hold(taken, claimedAt).finally(() => {
        inFlight.delete(holding)
        wake.wake()
      })
      inFlight.add(holding)
    }
  } finally {
    await Promise.allSettled(inFlight)
  }
}

export function normalizeSlots(value: number | undefined): number {
  const slots = value ?? 1
  if (!Number.isSafeInteger(slots) || slots < 1) {
    throw new Error("[SixbWorker] Worker concurrency must be a positive safe integer.")
  }
  return slots
}
