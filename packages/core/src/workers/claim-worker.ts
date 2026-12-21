import { waitUnlessAborted } from "../shared/backoff"
import { RUN_LEASE_MS } from "../storage/run-claim"
import type { WorkWatch } from "../storage/work-wakeups"
import { Worker } from "./worker"

/** How long a worker with free slots waits before it looks again, when it found nothing ready. */
const IDLE_MS = 1_000
/**
 * The longest it waits when its storage tells it of queued work: a wake-up can be lost. PostgreSQL
 * announces only the sleeps due within twice this (`148-work-wakeups.sql`): keep it at 5 s or less.
 */
const WATCHED_IDLE_MS = 5_000
const MAX_CONSECUTIVE_CLAIM_FAILURES = 5
/**
 * A claim still pending after this counts as failed. A database client can leave a query pending
 * for good after its server restarts, and a worker waiting on one would never claim, drain or stop.
 */
const CLAIM_TIMEOUT_MS = 60_000

/**
 * A worker that claims its work from a table, a run, a job or a turn, and holds each claim in one
 * of its slots. It claims while a slot is free. With nothing ready it waits until a claim it held
 * ends, which may leave another ready, until `watch` says work is, or until work that was waiting
 * for a time is due; without `watch`, a second.
 *
 * The slots are the worker's, not its claim loop's. Five claims that fail in a row throw, and the
 * loop restarts as `Worker` restarts any `run` that throws, while the claims it holds go on under
 * their own leases: a long run never keeps the free slots from claiming once the database is back.
 * Ten restarts that fail declare the worker unhealthy. `stop` and `drain` wait for the claims held.
 */
export abstract class ClaimWorker<T> extends Worker {
  /** Claims this worker holds at once. */
  readonly concurrency: number
  private readonly claimsHeld = new Set<Promise<void>>()
  /** Ends an idle or full wait early: a claim this worker held ended, or work is ready. */
  private wake = new AbortController()

  constructor(concurrency: number | undefined) {
    super()
    this.concurrency = normalizeSlots(concurrency)
  }

  /**
   * Stops claiming and waits for the claims held to end. When `timeoutMs` elapses first, it stops
   * them, which hands them back, and returns `false`.
   */
  async drain(timeoutMs?: number): Promise<boolean> {
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
      throw new Error("[SixbWorker] Drain timeout must be a non-negative finite number.")
    }
    return this.drainRunning(timeoutMs)
  }

  /** Takes one ready item from its table, or finds none: a query, which the loop bounds. */
  protected abstract claim(signal: AbortSignal): Promise<T | null>

  /**
   * Runs what a claim took, sent at `claimedAt` on this process's clock, and lets it go. `signal` is
   * the worker's stop, which a restart of the claim loop leaves alone.
   */
  protected abstract hold(item: T, claimedAt: number, signal: AbortSignal): Promise<void>

  /**
   * Calls `onReady` when work may be ready, so an idle worker claims it at once rather than at its
   * next look. Without a watch, the worker looks every second.
   */
  protected watch(_onReady: () => void): WorkWatch | undefined | Promise<WorkWatch | undefined> {
    return undefined
  }

  /**
   * Lets go of what a claim took once its timeout had passed. No slot holds it, and its lease lapses
   * as a lost worker's does; this releases only what the claim opened in this process.
   */
  protected abandon?(item: T): Promise<void>

  protected async run(signal: AbortSignal): Promise<void> {
    const claiming = AbortSignal.any([signal, this.drainSignal])
    const watch = await this.watch(() => this.wakeUp())

    try {
      await this.claimLoop(signal, claiming, watch)
    } finally {
      watch?.stop()
    }
  }

  protected override async settle(): Promise<void> {
    await Promise.allSettled([...this.claimsHeld])
  }

  /**
   * Claims while a slot is free, and holds each claim in its slot. Returns once `claiming` aborts,
   * and throws after five claims in a row fail, in both cases leaving the claims it holds to run.
   */
  private async claimLoop(
    signal: AbortSignal,
    claiming: AbortSignal,
    watch: WorkWatch | undefined
  ): Promise<void> {
    let failures = 0
    /** Whether the last look found nothing either, with no wake-up since. */
    let quiet = false

    while (!claiming.aborted) {
      // Taken before the slot count and the claim: a wake while either runs is not missed.
      const woken = AbortSignal.any([claiming, this.wake.signal])

      if (this.claimsHeld.size >= this.concurrency) {
        await untilAborted(woken)
        continue
      }

      const claimedAt = Date.now()
      const claimed = this.claim(signal)
      let item: T | null
      try {
        item = await withinClaimTimeout(claimed, this.constructor.name)
        failures = 0
      } catch (error) {
        this.abandonLate(claimed)
        failures += 1
        if (failures >= MAX_CONSECUTIVE_CLAIM_FAILURES) {
          throw new Error(
            `[SixbWorker] ${this.constructor.name}: ${MAX_CONSECUTIVE_CLAIM_FAILURES} claims in a row failed.`,
            { cause: error }
          )
        }
        await waitUnlessAborted(IDLE_MS, claiming)
        continue
      }

      if (item === null) {
        const idleMs = watch ? await this.watchedIdleMs(watch, quiet, woken) : IDLE_MS
        await waitUnlessAborted(idleMs, woken)
        quiet = !woken.aborted
        continue
      }

      quiet = false
      this.keep(this.hold(item, claimedAt, signal))
    }
  }

  /**
   * How long a watched worker waits after a look that found nothing: until what waits for a time of
   * its own is due, such as a lost worker's lease. After a wake-up, its first wait is a second at
   * most: another worker's claim may have held what its look passed over.
   */
  private async watchedIdleMs(
    watch: WorkWatch,
    quiet: boolean,
    woken: AbortSignal
  ): Promise<number> {
    const longest = quiet ? WATCHED_IDLE_MS : IDLE_MS

    let readyMs: number | null
    try {
      const asked = withinClaimTimeout(watch.nextReadyMs(), this.constructor.name)
      const answered = await unlessAborted(asked, woken)
      // Woken: there is nothing left to wait for.
      if (answered === undefined) {
        asked.catch(() => undefined)
        return 0
      }
      readyMs = answered
    } catch {
      // The next claim meets the same outage, and counts it.
      return IDLE_MS
    }

    if (readyMs === null) return longest
    return readyMs > 0 ? Math.min(readyMs, longest) : IDLE_MS
  }

  /** What a claim that timed out still takes, if anything, is let go of: no slot holds it. */
  private abandonLate(claimed: Promise<T | null>): void {
    claimed
      .then(
        (late) => (late === null ? undefined : this.abandon?.(late)),
        // A claim that failed took nothing, and the loop counted it already.
        () => undefined
      )
      .catch((error: unknown) => {
        console.error(
          `[SixbWorker] ${this.constructor.name} could not let go of a late claim.`,
          error
        )
      })
  }

  /** Holds a claim in a slot until it ends, then wakes the loop: its end may leave another ready. */
  private keep(holding: Promise<void>): void {
    const slot = holding
      .catch((error: unknown) => {
        console.error(`[SixbWorker] ${this.constructor.name} could not hold a claim.`, error)
      })
      .finally(() => {
        this.claimsHeld.delete(slot)
        this.wakeUp()
      })
    this.claimsHeld.add(slot)
  }

  private wakeUp(): void {
    this.wake.abort()
    this.wake = new AbortController()
  }
}

export function normalizeSlots(value: number | undefined): number {
  const slots = value ?? 1
  if (!Number.isSafeInteger(slots) || slots < 1) {
    throw new Error("[SixbWorker] Worker concurrency must be a positive safe integer.")
  }
  return slots
}

/** Resolves once `signal` aborts. */
function untilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()

  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
}

/**
 * `promise`'s value, or `undefined` once `signal` aborts first. The listener goes either way: an
 * idle worker races one per look, and each one left behind would keep its signal alive until the
 * next wake-up, which may be days away.
 */
async function unlessAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return undefined

  let onAbort: () => void = () => {}
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined)
  })
  signal.addEventListener("abort", onAbort, { once: true })

  try {
    return await Promise.race([promise, aborted])
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

/**
 * `claim`, or a rejection once it has been pending for `CLAIM_TIMEOUT_MS`. What it takes after that
 * is held by no one, and its lease ends as a lost worker's does.
 */
function withinClaimTimeout<T>(claim: Promise<T>, worker: string): Promise<T> {
  return within(
    claim,
    CLAIM_TIMEOUT_MS,
    `[SixbWorker] ${worker}: a claim took over ${CLAIM_TIMEOUT_MS / 1000} s.`
  )
}

/**
 * A write that lets go of a claim, `name`'s, or a rejection once it has been pending for a lease's
 * length: the lease has run out by then, and the next claim takes over. A write left pending for
 * good, as a database client can leave one after its server restarts, would hold its slot forever.
 */
export function withinLease<T>(write: Promise<T>, name: string): Promise<T> {
  return within(
    write,
    RUN_LEASE_MS,
    `[SixbWorker] Letting go of ${name} took over ${RUN_LEASE_MS / 1000} s.`
  )
}

/** `promise`, or a rejection with `message` once it has been pending for `ms`. */
async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })

  try {
    return await Promise.race([promise, timedOut])
  } finally {
    clearTimeout(timer)
  }
}
