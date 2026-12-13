import { waitUnlessAborted } from "../shared/backoff"
import { matchesWorkerSizes } from "../storage/run-claim"
import {
  CLAIM_IDLE_MS,
  type ClaimWake,
  createClaimWake,
  MAX_CONSECUTIVE_CLAIM_FAILURES,
  normalizeSlots,
  withinClaimTimeout,
} from "./claim-loop"
import type { WorkerSize } from "./sizes"
import { Worker, type WorkerRunEnd } from "./worker"

export const WORKER_CLASSES = ["realtime", "compute"] as const
export type WorkerClass = (typeof WORKER_CLASSES)[number]

export const WORKER_KINDS = [
  "agent",
  "workflow",
  "render",
  "agent-jobs",
  "sync",
  "pipeline",
  "projection",
  "lake",
  "indexing",
] as const

export type WorkerKind = (typeof WORKER_KINDS)[number]

/** Canonical mapping of every unified worker kind to its execution class. */
export const WORKER_CLASS_OF: Readonly<Record<WorkerKind, WorkerClass>> = {
  agent: "realtime",
  workflow: "realtime",
  render: "realtime",
  "agent-jobs": "realtime",
  sync: "compute",
  pipeline: "compute",
  projection: "compute",
  lake: "compute",
  indexing: "compute",
}

export const DEFAULT_REALTIME_CONCURRENCY = 8
export const DEFAULT_COMPUTE_CONCURRENCY = 1

export interface WorkSourceClaimFilter {
  /** Sizes this worker claims; `undefined` claims every size. */
  readonly sizes?: readonly WorkerSize[]
}

/**
 * One kind of work claimed and executed inside {@link MultiplexedWorker}.
 * Each worker package exports a source without duplicating claim-loop supervision,
 * concurrency budgeting, `--idle-timeout`, or `--max-jobs`.
 */
export interface WorkSource<T = unknown> {
  readonly kind: WorkerKind
  readonly class: WorkerClass
  /** True for sources whose storage rows carry a `size` column (sync, pipeline). */
  readonly sized: boolean
  /** Human label used in timeout/failure errors (e.g. "a sync run"). */
  readonly what: string
  /** Optional per-source slot cap within its pool (e.g. cap background jobs beside chat turns). */
  maxSlots?(poolSlots: number): number
  /** Optional one-time setup before claiming begins (e.g. broker wakeup or definition registration). */
  start?(wake: ClaimWake): Promise<void>
  /** Claims one ready item matching `filter`, or returns `null`. */
  claim(filter: WorkSourceClaimFilter): Promise<T | null>
  /** Runs the claimed item under `signal` until completion or abort. */
  hold(taken: T, claimedAt: number, signal: AbortSignal): Promise<void>
  /** Optional drain after all in-flight holds settle (e.g. subagents, detached sandbox teardowns). */
  drain?(): Promise<void>
  /** Optional teardown after claiming stops (e.g. unsubscribe broker wakeups). */
  stop?(): Promise<void>
}

export interface MultiplexedWorkerOptions {
  /** Active sources for this worker process. */
  readonly sources: readonly WorkSource[]
  /** Optional size filter. Unsized sources are skipped automatically when `"small"` is excluded. */
  readonly sizes?: readonly WorkerSize[]
  /** Concurrent slots for the realtime pool (defaults to 8 when realtime sources exist). */
  readonly realtimeConcurrency?: number
  /** Concurrent slots for the compute pool (defaults to 1 when compute sources exist). */
  readonly computeConcurrency?: number
  /** Exit cleanly (`"finished"`) once all pools stay idle this long. */
  readonly idleTimeoutMs?: number
  /** Exit cleanly (`"finished"`) after claiming and completing this many items total. */
  readonly maxJobs?: number
  /** Poll interval when a pool finds nothing ready. Defaults to 1000 ms. */
  readonly idlePollMs?: number
}

interface PoolState {
  readonly workerClass: WorkerClass
  readonly slots: number
  readonly sources: readonly WorkSource[]
  readonly wake: ClaimWake
  readonly inFlight: Set<Promise<void>>
  readonly perSourceInFlight: Map<WorkSource, number>
  readonly perSourceFailures: Map<WorkSource, number>
  nextIndex: number
  /** Generation at which this pool last completed a clean empty rotation across its sources. */
  emptyAtGeneration: number
}

/**
 * Runs one or two isolated claim pools (`realtime` and `compute`) inside one worker process,
 * sharing atomic `--max-jobs` accounting, race-free `--idle-timeout`, and coordinated graceful
 * shutdown / drain.
 */
export class MultiplexedWorker extends Worker {
  private readonly activeSources: readonly WorkSource[]
  private readonly sizes: readonly WorkerSize[] | undefined
  private readonly realtimeSlots: number
  private readonly computeSlots: number
  private readonly idleTimeoutMs: number | undefined
  private readonly maxJobs: number | undefined
  private readonly idlePollMs: number

  constructor(options: MultiplexedWorkerOptions) {
    super()
    if (options.idleTimeoutMs !== undefined) {
      if (!Number.isFinite(options.idleTimeoutMs) || options.idleTimeoutMs <= 0) {
        throw new Error("[SixbWorker] Idle timeout must be a positive finite number.")
      }
    }
    if (options.maxJobs !== undefined) {
      if (!Number.isSafeInteger(options.maxJobs) || options.maxJobs < 1) {
        throw new Error("[SixbWorker] Max jobs must be a positive safe integer.")
      }
    }
    this.sizes = options.sizes
    // Skip unsized sources completely when the configured size filter excludes "small".
    this.activeSources = options.sources.filter(
      (source) => source.sized || matchesWorkerSizes(undefined, options.sizes)
    )
    this.realtimeSlots = normalizeSlots(options.realtimeConcurrency ?? DEFAULT_REALTIME_CONCURRENCY)
    this.computeSlots = normalizeSlots(options.computeConcurrency ?? DEFAULT_COMPUTE_CONCURRENCY)
    this.idleTimeoutMs = options.idleTimeoutMs
    this.maxJobs = options.maxJobs
    this.idlePollMs = options.idlePollMs ?? CLAIM_IDLE_MS
  }

  /** Total concurrent slots across the active pools. */
  get concurrency(): number {
    let total = 0
    if (this.activeSources.some((source) => source.class === "realtime")) {
      total += this.realtimeSlots
    }
    if (this.activeSources.some((source) => source.class === "compute")) {
      total += this.computeSlots
    }
    return total
  }

  /** The sources actively polled by this worker after size filtering. */
  get kinds(): readonly WorkerKind[] {
    return this.activeSources.map((source) => source.kind)
  }

  /**
   * Stops claiming and waits for work in flight to finish. Falls back to `stop()` if `timeoutMs`
   * elapses first.
   */
  async drain(timeoutMs?: number): Promise<boolean> {
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
      throw new Error("[SixbWorker] Drain timeout must be a non-negative finite number.")
    }
    return this.drainRunning(timeoutMs)
  }

  protected async run(signal: AbortSignal): Promise<WorkerRunEnd | undefined> {
    const externalStop = AbortSignal.any([signal, this.drainSignal])
    if (this.activeSources.length === 0) {
      if (this.idleTimeoutMs !== undefined) {
        await waitUnlessAborted(this.idleTimeoutMs, externalStop)
        return externalStop.aborted ? undefined : "finished"
      }
      await waitForSignal(externalStop)
      return undefined
    }

    const pools = this.buildPools()
    const finishController = new AbortController()
    const claiming = AbortSignal.any([externalStop, finishController.signal])
    let finishedCleanly = false

    // Shared atomic job budget across all pools.
    let remainingReservations = this.maxJobs ?? Number.POSITIVE_INFINITY
    let pendingClaims = 0
    let totalInFlight = 0
    // Monotonic activity generation: bumped on every claim, wake, or hold completion so an idle
    // timer never fires while a wake or rotation is racing it.
    let activityGeneration = 0
    let idleSince: number | null = null

    const markActivity = () => {
      activityGeneration += 1
      idleSince = null
    }

    const wakeAll = () => {
      for (const pool of pools) pool.wake.wake()
    }

    const triggerFinish = () => {
      if (finishController.signal.aborted) return
      finishedCleanly = true
      finishController.abort()
      wakeAll()
    }

    const tryArmOrExpireIdle = (): number | null => {
      if (this.idleTimeoutMs === undefined) return null
      if (totalInFlight > 0 || pendingClaims > 0) {
        idleSince = null
        return null
      }
      const allEmpty = pools.every((pool) => pool.emptyAtGeneration === activityGeneration)
      if (!allEmpty) return null
      if (idleSince === null) idleSince = Date.now()
      const remaining = this.idleTimeoutMs - (Date.now() - idleSince)
      if (remaining <= 0) {
        triggerFinish()
        return 0
      }
      return remaining
    }

    const startedSources: WorkSource[] = []
    try {
      for (const pool of pools) {
        const poolWake: ClaimWake = {
          get signal() {
            return pool.wake.signal
          },
          get generation() {
            return pool.wake.generation
          },
          wake() {
            markActivity()
            pool.wake.wake()
          },
        }
        for (const source of pool.sources) {
          if (source.start) {
            await source.start(poolWake)
            startedSources.push(source)
          }
        }
      }

      const runPool = async (pool: PoolState): Promise<void> => {
        try {
          while (!claiming.aborted) {
            if (pool.inFlight.size >= pool.slots) {
              await Promise.race(pool.inFlight)
              continue
            }

            // If maxJobs reservations are all in use, wait for one to return or finish.
            if (remainingReservations <= 0) {
              if (pendingClaims === 0) {
                triggerFinish()
                break
              }
              await waitUnlessAborted(50, AbortSignal.any([claiming, pool.wake.signal]))
              continue
            }

            const scanGen = activityGeneration
            const wakeGen = pool.wake.generation
            let claimedWork: { source: WorkSource; taken: unknown; claimedAt: number } | null = null
            let hadError = false

            // Rotate round-robin across this pool's sources once per scan.
            for (let checked = 0; checked < pool.sources.length; checked += 1) {
              if (claiming.aborted || remainingReservations <= 0) break
              const index = (pool.nextIndex + checked) % pool.sources.length
              const source = pool.sources[index]
              if (!source) continue

              const activeForSource = pool.perSourceInFlight.get(source) ?? 0
              const cap = source.maxSlots ? source.maxSlots(pool.slots) : pool.slots
              if (activeForSource >= cap) continue

              // Reserve one maxJobs slot atomically BEFORE awaiting claim.
              remainingReservations -= 1
              pendingClaims += 1
              const claimedAt = Date.now()
              let taken: unknown = null
              try {
                taken = await withinClaimTimeout(source.claim({ sizes: this.sizes }), source.what)
                pool.perSourceFailures.set(source, 0)
              } catch (error) {
                remainingReservations += 1
                hadError = true
                const failures = (pool.perSourceFailures.get(source) ?? 0) + 1
                pool.perSourceFailures.set(source, failures)
                if (failures >= MAX_CONSECUTIVE_CLAIM_FAILURES) {
                  throw new Error(
                    `[SixbWorker] Claiming ${source.what} failed ${MAX_CONSECUTIVE_CLAIM_FAILURES} consecutive times.`,
                    { cause: error }
                  )
                }
                continue
              } finally {
                pendingClaims -= 1
              }

              if (taken !== null) {
                pool.nextIndex = (index + 1) % pool.sources.length
                claimedWork = { source, taken, claimedAt }
                break
              }

              // Nothing ready from this source: return the reservation immediately.
              remainingReservations += 1
            }

            if (claimedWork) {
              markActivity()
              const { source, taken, claimedAt } = claimedWork
              pool.perSourceInFlight.set(source, (pool.perSourceInFlight.get(source) ?? 0) + 1)
              totalInFlight += 1

              const holding = source.hold(taken, claimedAt, signal).finally(() => {
                pool.inFlight.delete(holding)
                pool.perSourceInFlight.set(
                  source,
                  Math.max(0, (pool.perSourceInFlight.get(source) ?? 1) - 1)
                )
                totalInFlight -= 1
                markActivity()
                pool.wake.wake()
              })
              pool.inFlight.add(holding)

              if (remainingReservations <= 0 && pendingClaims === 0) {
                triggerFinish()
              }
              continue
            }

            // Advance rotation cursor even when empty so next scan starts fairly.
            pool.nextIndex = (pool.nextIndex + 1) % pool.sources.length

            if (pool.wake.generation !== wakeGen || activityGeneration !== scanGen) {
              continue
            }

            if (!hadError) {
              pool.emptyAtGeneration = scanGen
              const idleRemaining = tryArmOrExpireIdle()
              if (idleRemaining === 0) break
              const waitMs =
                idleRemaining !== null ? Math.min(this.idlePollMs, idleRemaining) : this.idlePollMs
              await waitUnlessAborted(waitMs, AbortSignal.any([claiming, pool.wake.signal]))
            } else {
              await waitUnlessAborted(this.idlePollMs, claiming)
            }
          }
        } finally {
          await Promise.allSettled(pool.inFlight)
        }
      }

      await Promise.all(pools.map(runPool))
      return finishedCleanly && !externalStop.aborted ? "finished" : undefined
    } finally {
      await Promise.allSettled(startedSources.map((source) => source.stop?.()))
      await Promise.allSettled(this.activeSources.map((source) => source.drain?.()))
    }
  }

  private buildPools(): PoolState[] {
    const realtime = this.activeSources.filter((source) => source.class === "realtime")
    const compute = this.activeSources.filter((source) => source.class === "compute")
    const pools: PoolState[] = []

    if (realtime.length > 0) {
      pools.push(createPoolState("realtime", this.realtimeSlots, realtime))
    }
    if (compute.length > 0) {
      pools.push(createPoolState("compute", this.computeSlots, compute))
    }
    return pools
  }
}

function createPoolState(
  workerClass: WorkerClass,
  slots: number,
  sources: readonly WorkSource[]
): PoolState {
  return {
    workerClass,
    slots,
    sources,
    wake: createClaimWake(),
    inFlight: new Set(),
    perSourceInFlight: new Map(),
    perSourceFailures: new Map(),
    nextIndex: 0,
    emptyAtGeneration: -1,
  }
}

function waitForSignal(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true })
  })
}
