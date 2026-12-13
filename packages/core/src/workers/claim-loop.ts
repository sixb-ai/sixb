import { waitUnlessAborted } from "../shared/backoff"

/** How long a worker with free slots waits before it looks again, when it found nothing ready. */
export const CLAIM_IDLE_MS = 1_000
export const MAX_CONSECUTIVE_CLAIM_FAILURES = 5
/**
 * A claim still pending after this counts as failed. A database client can leave a query pending
 * for good after its server restarts, and a worker waiting on one would never drain or stop.
 */
const CLAIM_TIMEOUT_MS = 60_000

/**
 * Ends an idle wait early when external work arrives (for example, a broker notification that a
 * conversation turn was queued) or when a held slot frees up.
 */
export interface ClaimWake {
  /** Aborts when `wake()` is called; replaced by a fresh signal on each wake. */
  readonly signal: AbortSignal
  /** Monotonic counter incremented on every wake, so a wake during a scan is never lost. */
  readonly generation: number
  wake(): void
}

export function createClaimWake(): ClaimWake {
  let controller = new AbortController()
  let generation = 0
  return {
    get signal() {
      return controller.signal
    },
    get generation() {
      return generation
    },
    wake() {
      generation += 1
      const current = controller
      controller = new AbortController()
      current.abort()
    },
  }
}

export interface ClaimLoopInput<T> {
  /** Claims held at once. */
  readonly slots: number
  /** Stops the loop's claims: the worker's stop, or its drain. */
  readonly claiming: AbortSignal
  /** What one claim takes, as an error names it: "a run". */
  readonly what: string
  /** Optional wake signal to cut the idle wait short. */
  readonly wake?: ClaimWake
  /** Takes one ready item from its table, or finds none. */
  claim(): Promise<T | null>
  /** Runs what a claim took, sent at `claimedAt` on this process's clock, and lets it go. */
  hold(taken: T, claimedAt: number): Promise<void>
}

/**
 * Claims while a slot is free, and holds each claim in its slot. With nothing ready it waits a
 * second, or until a claim it held ends (or `wake` fires), which may have left another ready. It
 * returns once `claiming` aborts and every claim it held has ended, and throws after five claims
 * in a row fail.
 */
export async function claimLoop<T>(input: ClaimLoopInput<T>): Promise<void> {
  const { claiming } = input
  const inFlight = new Set<Promise<void>>()
  const wake = input.wake ?? createClaimWake()
  let failures = 0

  try {
    while (!claiming.aborted) {
      if (inFlight.size >= input.slots) {
        await Promise.race(inFlight)
        continue
      }

      const seenGen = wake.generation
      const claimedAt = Date.now()
      let taken: T | null
      try {
        taken = await withinClaimTimeout(input.claim(), input.what)
        failures = 0
      } catch (error) {
        failures += 1
        if (failures >= MAX_CONSECUTIVE_CLAIM_FAILURES) {
          throw new Error(
            `[SixbWorker] Claiming ${input.what} failed ${MAX_CONSECUTIVE_CLAIM_FAILURES} consecutive times.`,
            { cause: error }
          )
        }
        await waitUnlessAborted(CLAIM_IDLE_MS, claiming)
        continue
      }

      if (taken === null) {
        if (wake.generation !== seenGen) continue
        await waitUnlessAborted(CLAIM_IDLE_MS, AbortSignal.any([claiming, wake.signal]))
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

/**
 * `claim`, or a rejection once it has been pending for `CLAIM_TIMEOUT_MS`. What it takes after
 * that is held by no one, and its lease ends as a lost worker's does.
 */
export async function withinClaimTimeout<T>(claim: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(new Error(`[SixbWorker] Claiming ${what} took over ${CLAIM_TIMEOUT_MS / 1000} s.`)),
      CLAIM_TIMEOUT_MS
    )
  })
  try {
    return await Promise.race([claim, timedOut])
  } finally {
    clearTimeout(timer)
  }
}
