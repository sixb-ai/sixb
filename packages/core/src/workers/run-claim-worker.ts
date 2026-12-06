import { withFailureMessage } from "../errors/internal"
import { type BackoffPolicy, backoffDelay, waitUnlessAborted } from "../shared/backoff"
import type {
  ClaimNextRunInput,
  ExecutionRecord,
  ExecutionStorage,
  HandBackRunInput,
  RenewRunInput,
  RunExecution,
  TakenRun,
} from "../storage"
import { RUN_LEASE_MS } from "../storage/run-claim"
import { WorkerAbortError } from "./errors"
import { Worker } from "./worker"

/** Where a worker claims its runs from: the run table itself. */
export interface RunClaimStorage<TRun> {
  claimNext(input: ClaimNextRunInput): Promise<TakenRun<TRun> | null>
  renew(input: RenewRunInput): Promise<boolean>
  handBack(input: HandBackRunInput): Promise<boolean>
}

/** What the worker reads of a run it holds. */
interface ClaimedRun {
  readonly id: string
  readonly executionId: string
  readonly attempt: number
  readonly execution?: RunExecution
}

/** A run this worker holds, under the execution its claim made. */
export type HeldRun<TRun> = TakenRun<TRun> & {
  readonly execution: RunExecution
  /**
   * Set when the run has no attempts left. The execution finishes what already happened, a commit
   * that landed above all, and ends the run with this instead of doing anything new.
   */
  readonly givenUp?: Error
}

export interface RunClaimWorkerConfig<TRun> {
  readonly projectId: string
  readonly runs: RunClaimStorage<TRun>
  /** Where a run's durable execution is read. */
  readonly executions: Pick<ExecutionStorage, "getById">
  /** Runs this worker executes at once. Defaults to 1. */
  readonly concurrency?: number
  /** How many executions a run gets. Defaults to five. */
  readonly maxAttempts?: number
}

/** How long a worker with free slots waits before it looks again, when it found nothing ready. */
const IDLE_MS = 1_000
const RENEW_EVERY_MS = RUN_LEASE_MS / 3
/**
 * A worker that cannot renew stops this long before its lease ends, on its own clock, so the next
 * claim never overlaps it.
 */
const LEASE_MARGIN_MS = 10_000
const MAX_CONSECUTIVE_CLAIM_FAILURES = 5
const DEFAULT_MAX_ATTEMPTS = 5
const RETRY_BACKOFF: BackoffPolicy = { initialMs: 1_000, maxMs: 60_000 }

/**
 * A worker whose runs survive it: it claims runs straight from their table, holds each under a
 * lease it renews, and hands a run back when it cannot finish it. A run it loses, by a crash or a
 * lapsed lease, is the next claim's to resume. Recovery is described in this folder's README.
 */
export abstract class RunClaimWorker<TRun extends ClaimedRun> extends Worker {
  protected readonly projectId: string
  private readonly runs: RunClaimStorage<TRun>
  private readonly executions: Pick<ExecutionStorage, "getById">
  private readonly slots: number
  private readonly maxAttempts: number
  /** Ends an idle wait early, when a run this worker held ends. */
  private wake = new AbortController()

  constructor(config: RunClaimWorkerConfig<TRun>) {
    super()
    this.projectId = config.projectId
    this.runs = config.runs
    this.executions = config.executions
    this.slots = normalizeConcurrency(config.concurrency)
    this.maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  }

  /** Runs this worker executes at once. */
  get concurrency(): number {
    return this.slots
  }

  /**
   * Stops claiming and waits for the runs in flight to finish. When `timeoutMs` elapses first, it
   * stops them, which hands them back, and returns `false`.
   */
  async drain(timeoutMs?: number): Promise<boolean> {
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
      throw new Error("[SixbWorker] Drain timeout must be a non-negative finite number.")
    }
    return this.drainRunning(timeoutMs)
  }

  /** Run what is left of a run this worker holds, and record how it ended. */
  protected abstract executeRun(held: HeldRun<TRun>, signal: AbortSignal): Promise<void>

  /** How long a run whose execution failed with `error` waits before a claim may take it again. */
  protected retryAfterMs(run: TRun, _error: unknown): number {
    return backoffDelay(run.attempt - 1, RETRY_BACKOFF)
  }

  /**
   * Whether an execution that failed with `error` used up one of the run's attempts. False for a
   * failure that was never the run's to count, such as a run this worker leaves to another.
   */
  protected spendsAttempt(_error: unknown): boolean {
    return true
  }

  /** The durable execution behind a run: a run with none has nothing to run under. */
  protected async requireExecution(run: TRun): Promise<ExecutionRecord> {
    const execution = await this.executions.getById({
      projectId: this.projectId,
      id: run.executionId,
    })
    if (execution) return execution

    throw new Error(
      `[SixbWorker] Run '${run.id}' references missing execution '${run.executionId}'.`
    )
  }

  protected async run(signal: AbortSignal): Promise<void> {
    const inFlight = new Set<Promise<void>>()
    const claiming = AbortSignal.any([signal, this.drainSignal])
    let failures = 0

    try {
      while (!claiming.aborted) {
        if (inFlight.size >= this.slots) {
          await Promise.race(inFlight)
          continue
        }

        const claimedAt = Date.now()
        let taken: TakenRun<TRun> | null
        try {
          taken = await this.runs.claimNext({ projectId: this.projectId })
          failures = 0
        } catch (error) {
          failures += 1
          if (failures >= MAX_CONSECUTIVE_CLAIM_FAILURES) {
            throw new Error(
              `[SixbWorker] Claiming a run failed ${MAX_CONSECUTIVE_CLAIM_FAILURES} consecutive times.`,
              { cause: error }
            )
          }
          await waitUnlessAborted(IDLE_MS, claiming)
          continue
        }

        if (!taken) {
          await waitUnlessAborted(IDLE_MS, AbortSignal.any([claiming, this.wake.signal]))
          continue
        }

        const holding = this.hold(taken, claimedAt, signal).finally(() => {
          inFlight.delete(holding)
          this.wakeUp()
        })
        inFlight.add(holding)
      }
    } finally {
      await Promise.allSettled(inFlight)
    }
  }

  /** A run that ends may leave another ready, such as the next run of the same Sync. */
  private wakeUp(): void {
    this.wake.abort()
    this.wake = new AbortController()
  }

  private async hold(taken: TakenRun<TRun>, claimedAt: number, signal: AbortSignal): Promise<void> {
    const { run } = taken
    if (!run.execution) {
      throw new Error(`[SixbWorker] Run '${run.id}' was claimed without an execution.`)
    }

    const held = { projectId: this.projectId, id: run.id, executionToken: run.execution.token }
    const lease = keepLease({
      runId: run.id,
      claimedAt,
      signal,
      renew: () => this.runs.renew(held),
    })

    try {
      await this.executeRun(
        {
          ...taken,
          execution: run.execution,
          ...(run.attempt > this.maxAttempts
            ? { givenUp: runAttemptsSpent(run.id, this.maxAttempts) }
            : {}),
        },
        lease.signal
      )
    } catch (error) {
      // Another claim may hold the run by now, and this execution's writes are fenced from it.
      if (lease.lost) return

      // A worker that was stopped spent nothing.
      const stopped = signal.aborted
      const spent = !stopped && this.spendsAttempt(error)

      try {
        const handedBack = await this.runs.handBack({
          ...held,
          spentAttempt: spent,
          ...(stopped ? {} : { retryAfterMs: this.retryAfterMs(run, error) }),
        })

        // A run the execution ended, as failed, has said all there is to say about its error.
        if (handedBack && spent) {
          console.error(
            `[SixbWorker] Run '${run.id}' did not finish; it will be tried again.`,
            error
          )
        }
      } catch (handBackError) {
        // Its lease runs out instead.
        console.error(`[SixbWorker] Could not hand back run '${run.id}'.`, handBackError, error)
      }
    } finally {
      lease.stop()
    }
  }
}

export interface RunLease {
  /** Aborts when the worker stops or the lease is lost. */
  readonly signal: AbortSignal
  readonly lost: boolean
  stop(): void
}

export interface KeepLeaseInput {
  readonly runId: string
  /** When the claim was sent, on this process's clock: the lease it took runs from then. */
  readonly claimedAt: number
  /** The worker's stop. */
  readonly signal: AbortSignal
  /** Extends the lease by `RUN_LEASE_MS`. False once another claim holds the run. */
  renew(): Promise<boolean>
  /** Why the execution aborts once the lease is gone. Defaults to a {@link WorkerAbortError}. */
  lostReason?(): Error
}

/**
 * Renews a run's lease every third of it, and aborts the execution once the lease is gone: when a
 * renewal finds another token on the run, or when renewals have failed until the lease is nearly
 * over. Times are this process's own, measured from before each request, so they err early.
 */
export function keepLease(input: KeepLeaseInput): RunLease {
  const { runId, claimedAt, signal } = input
  const lost = new AbortController()
  const stopped = new AbortController()

  const lose = () => {
    lost.abort(
      input.lostReason?.() ?? new WorkerAbortError(`[SixbWorker] Run '${runId}' lost its lease.`)
    )
    stopped.abort()
  }

  let expiry: ReturnType<typeof setTimeout> | undefined
  const expireAfter = (since: number) => {
    clearTimeout(expiry)
    expiry = setTimeout(lose, since + RUN_LEASE_MS - LEASE_MARGIN_MS - Date.now())
  }
  expireAfter(claimedAt)

  void (async () => {
    while (!stopped.signal.aborted) {
      await waitUnlessAborted(RENEW_EVERY_MS, stopped.signal)
      if (stopped.signal.aborted) return

      const sentAt = Date.now()
      try {
        if (!(await input.renew())) return lose()
        if (!stopped.signal.aborted) expireAfter(sentAt)
      } catch (error) {
        console.error(`[SixbWorker] Could not renew the lease of run '${runId}'; retrying.`, error)
      }
    }
  })()

  return {
    signal: AbortSignal.any([signal, lost.signal]),
    get lost() {
      return lost.signal.aborted
    },
    stop() {
      clearTimeout(expiry)
      stopped.abort()
    },
  }
}

/** A run that resumed this many times without ending is not going to end by resuming. */
class RunAttemptsSpentError extends Error {
  readonly name = "RunAttemptsSpentError"

  constructor(runId: string, attempts: number) {
    super(`[SixbWorker] Run '${runId}' was given up after ${attempts} attempts.`)
  }
}

export function runAttemptsSpent(runId: string, attempts: number): Error {
  return withFailureMessage(
    new RunAttemptsSpentError(runId, attempts),
    `Its worker stopped ${attempts} times before it could finish.`
  )
}

function normalizeConcurrency(value: number | undefined): number {
  const concurrency = value ?? 1
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error("[SixbWorker] Worker concurrency must be a positive safe integer.")
  }
  return concurrency
}
