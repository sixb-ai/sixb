import { waitUnlessAborted } from "../shared/backoff"
import type { WorkerBudget } from "./budget"
import { WorkerOutOfMemoryError } from "./errors"
import type { WorkerSize } from "./sizes"

/** How long a worker with free slots waits before it looks again, when it found nothing ready. */
const IDLE_MS = 1_000
const MAX_CONSECUTIVE_CLAIM_FAILURES = 5
/**
 * A claim still pending after this counts as failed. A database client can leave a query pending
 * for good after its server restarts, and a worker waiting on one would never go idle or drain.
 */
const CLAIM_TIMEOUT_MS = 60_000
/**
 * How often a worker with a budget reads its memory, beside the read before every claim. A run can
 * grow by a gigabyte in a second, and the system's out-of-memory killer may take more than the
 * worker once it acts, so the worker reads often enough to act first.
 */
const MEMORY_CHECK_MS = 100
/** The share of its memory past which a worker claims nothing more, and exits once empty. */
const CLAIMING_SHARE = 0.6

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

/** What the next claim may take. Empty for a worker without a budget: it takes anything. */
export interface ClaimFilter {
  /** The size of run to take. Tables whose work has no size ignore it. */
  readonly size?: WorkerSize
  /** Take only work no execution has spent an attempt on. */
  readonly firstTryOnly?: boolean
}

export interface ClaimLoopInput<T> {
  /** Claims held at once. */
  readonly slots: number
  /** The worker's stop. Every claim it holds aborts with it. */
  readonly signal: AbortSignal
  /** Stops the loop's claims: the worker's stop, or its drain. */
  readonly claiming: AbortSignal
  /** What one claim takes, as an error names it: "a run". */
  readonly what: string
  /** Wakes the idle wait from outside too, as the agent worker does when a turn is queued. */
  readonly wake?: ClaimWake
  /**
   * Holds the worker to one size, as a worker started for that size is. Without one it claims
   * every size, as many at once as its slots, as `sixb dev` does.
   */
  readonly budget?: WorkerBudget
  /** Takes one ready item from its table, or finds none. */
  claim(filter: ClaimFilter): Promise<T | null>
  /** The attempt a claim made: 1 for a first try. */
  attempt(taken: T): number
  /**
   * Runs what a claim took, sent at `claimedAt` on this process's clock, and lets it go. `signal`
   * aborts when the worker stops, or with a {@link WorkerOutOfMemoryError} when it is over its
   * memory.
   */
  hold(taken: T, claimedAt: number, signal: AbortSignal): Promise<void>
}

/**
 * How a claim loop ended: `stopped` by its worker's stop or drain, `recycled` by its memory, which
 * a fresh process starts again from, or `idle`, with nothing to do for its budget's idle time.
 */
export type ClaimLoopEnd = "stopped" | "recycled" | "idle"

/**
 * Claims while a slot is free, and holds each claim in its slot. With nothing ready it waits a
 * second, or until it is woken: a claim it held ended, which may have left another ready, or
 * `wake` was. It returns once `claiming` aborts and every claim it held has ended, and throws
 * after five claims in a row fail.
 *
 * With a budget it claims only its size, and holds a retry alone: while it holds anything it
 * claims first tries only, and while it holds a retry it claims nothing, so work that once failed
 * cannot take other work down with it again. Past 60% of its memory it claims nothing more and
 * returns `recycled` once empty, though one that starts past it still claims one thing first; past all of it, it aborts what it holds, which spends each
 * attempt, and returns once those end. Holding nothing and finding nothing ready for its idle
 * time, it returns `idle`.
 */
export async function claimLoop<T>(input: ClaimLoopInput<T>): Promise<ClaimLoopEnd> {
  const { budget, claiming } = input
  const wake = input.wake ?? new ClaimWake()
  const inFlight = new Set<Promise<void>>()
  const overMemory = new AbortController()
  const holdSignal = AbortSignal.any([input.signal, overMemory.signal])
  let retriesHeld = 0
  let full = false
  // Whether it has claimed anything: a worker that starts past 60% still runs one thing.
  let claimed = false
  let failures = 0
  // Since when it has held nothing.
  let idleSince = Date.now()

  const checkMemory = () => {
    if (!budget || overMemory.signal.aborted) return
    const rss = budget.rss()
    if (rss > budget.memoryBytes) {
      full = true
      overMemory.abort(
        new WorkerOutOfMemoryError(
          `[SixbWorker] The worker used ${megabytes(rss)} of its ${megabytes(budget.memoryBytes)}; ${inFlight.size > 0 ? "what it held fails, to be tried again in a fresh worker" : "it exits for a fresh worker"}.`
        )
      )
      console.error(overMemory.signal.reason.message)
      wake.wake()
    } else if (!full && rss > budget.memoryBytes * CLAIMING_SHARE) {
      full = true
      console.warn(
        claimed
          ? `[SixbWorker] The worker uses ${megabytes(rss)} of its ${megabytes(budget.memoryBytes)}; it claims nothing more and exits once what it holds ends.`
          : `[SixbWorker] The worker starts at ${megabytes(rss)} of its ${megabytes(budget.memoryBytes)}; it runs one thing, then exits for a fresh worker.`
      )
      wake.wake()
    }
  }
  const memoryTimer = budget ? setInterval(checkMemory, MEMORY_CHECK_MS) : undefined

  try {
    while (!claiming.aborted) {
      checkMemory()
      // One that started full claims once, so a machine with little to spare still gets work done.
      const startedFull = full && !claimed
      if (full && inFlight.size === 0 && !startedFull) return "recycled"
      if (
        (full && !(startedFull && inFlight.size === 0)) ||
        retriesHeld > 0 ||
        inFlight.size >= input.slots
      ) {
        await Promise.race(inFlight)
        continue
      }

      const claimedAt = Date.now()
      let taken: T | null
      try {
        taken = await withinClaimTimeout(
          input.claim(budget ? { size: budget.size, firstTryOnly: inFlight.size > 0 } : {}),
          input.what
        )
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
        if (budget && inFlight.size === 0 && Date.now() - idleSince >= budget.idleExitMs) {
          return "idle"
        }
        await waitUnlessAborted(IDLE_MS, AbortSignal.any([claiming, wake.signal]))
        continue
      }

      claimed = true
      const retry = budget !== undefined && input.attempt(taken) > 1
      if (retry) retriesHeld += 1
      const holding = input.hold(taken, claimedAt, holdSignal).finally(() => {
        if (retry) retriesHeld -= 1
        inFlight.delete(holding)
        if (inFlight.size === 0) idleSince = Date.now()
        wake.wake()
      })
      inFlight.add(holding)
    }
    return "stopped"
  } finally {
    clearInterval(memoryTimer)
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
async function withinClaimTimeout<T>(claim: Promise<T>, what: string): Promise<T> {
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

function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1024 ** 2)} MB`
}
