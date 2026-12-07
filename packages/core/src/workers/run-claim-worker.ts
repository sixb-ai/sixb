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
import type { WorkerBudget } from "./budget"
import { claimLoop, normalizeSlots } from "./claim-loop"
import { stoppedByWorker, WorkerAbortError, WorkerOutOfMemoryError } from "./errors"
import { Worker, type WorkerRunEnd } from "./worker"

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
  /** Holds the worker to one size, as one started for that size is. Without it, it takes any. */
  readonly budget?: WorkerBudget
}

const RENEW_EVERY_MS = RUN_LEASE_MS / 3
/**
 * A worker that cannot renew stops this long before its lease ends, on its own clock, so the next
 * claim never overlaps it.
 */
const LEASE_MARGIN_MS = 10_000
/** Executions a run gets by default; a claim past them gives it up. */
const RUN_MAX_ATTEMPTS = 5
/** How long a run whose execution failed waits: one second, doubling, at most a minute. */
const RUN_RETRY_BACKOFF: BackoffPolicy = { initialMs: 1_000, maxMs: 60_000 }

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
  private readonly budget: WorkerBudget | undefined

  constructor(config: RunClaimWorkerConfig<TRun>) {
    super()
    this.projectId = config.projectId
    this.runs = config.runs
    this.executions = config.executions
    this.slots = normalizeSlots(config.concurrency)
    this.maxAttempts = config.maxAttempts ?? RUN_MAX_ATTEMPTS
    this.budget = config.budget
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
    return backoffDelay(run.attempt - 1, RUN_RETRY_BACKOFF)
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

  protected async run(signal: AbortSignal): Promise<WorkerRunEnd> {
    const end = await claimLoop({
      slots: this.slots,
      signal,
      claiming: AbortSignal.any([signal, this.drainSignal]),
      what: "a run",
      ...(this.budget ? { budget: this.budget } : {}),
      claim: (filter) => this.runs.claimNext({ projectId: this.projectId, ...filter }),
      attempt: (taken) => taken.run.attempt,
      hold: (taken, claimedAt, held) => this.hold(taken, claimedAt, held),
    })
    return end === "recycled" ? "finished" : undefined
  }

  private async hold(taken: TakenRun<TRun>, claimedAt: number, signal: AbortSignal): Promise<void> {
    const { run } = taken
    const { execution } = run
    if (!execution) {
      throw new Error(`[SixbWorker] Run '${run.id}' was claimed without an execution.`)
    }

    const held = { projectId: this.projectId, id: run.id, executionToken: execution.token }
    return holdClaim({
      name: `run '${run.id}'`,
      claimedAt,
      signal,
      attempt: run.attempt,
      maxAttempts: this.maxAttempts,
      renew: () => this.runs.renew(held),
      handBack: (outcome) => this.runs.handBack({ ...held, ...outcome }),
      retryAfterMs: (error) => this.retryAfterMs(run, error),
      spendsAttempt: (error) => this.spendsAttempt(error),
      execute: (leased, { givenUp }) =>
        this.executeRun({ ...taken, execution, ...(givenUp ? { givenUp } : {}) }, leased),
    })
  }
}

/** How a claim's attempts stand, as its execution is told. */
export interface ClaimAttempts {
  /** Set past the last attempt: the execution ends what it holds with this, doing nothing new. */
  readonly givenUp?: Error
  /** This is the last attempt: an execution that fails now is not tried again. */
  readonly last: boolean
}

export interface HoldClaimInput {
  /** What the claim holds, as messages name it: "run 'r1'". */
  readonly name: string
  /** When the claim was sent, on this process's clock. */
  readonly claimedAt: number
  /**
   * The worker's stop, which hands the claim back at no cost; or its memory, a
   * `WorkerOutOfMemoryError`, which spends the attempt.
   */
  readonly signal: AbortSignal
  /** The attempt the claim made. */
  readonly attempt: number
  /** Executions it gets. Defaults to five. */
  readonly maxAttempts?: number
  /** Extends the lease. False once another claim holds it. */
  renew(): Promise<boolean>
  /** Lets go of the claim: spent when its execution failed, unspent when the worker stopped. */
  handBack(outcome: {
    readonly spentAttempt: boolean
    readonly retryAfterMs?: number
  }): Promise<boolean>
  /** How long a failed execution waits. Defaults to one second, doubling, at most a minute. */
  retryAfterMs?(error: unknown): number
  /** Whether a failed execution spent its attempt. Defaults to true. */
  spendsAttempt?(error: unknown): boolean
  /** Why the execution aborts once the lease is gone. */
  lostReason?(): Error
  /** Runs what the claim holds, under the lease's signal, and records how it ended. */
  execute(signal: AbortSignal, attempts: ClaimAttempts): Promise<void>
}

/**
 * Holds a claim while its execution runs: renews its lease, tells the execution when its attempts
 * are spent, and hands it back when the execution throws. A failed execution spends its attempt,
 * unless `spendsAttempt` says it was never the claim's to count, and waits its backoff; one the
 * worker stopped spends nothing. A lost lease hands back nothing: the
 * claim is another worker's by then, and this execution's writes are fenced from it.
 */
export async function holdClaim(input: HoldClaimInput): Promise<void> {
  const { name, attempt, signal } = input
  const maxAttempts = input.maxAttempts ?? RUN_MAX_ATTEMPTS
  const lease = keepLease({
    name,
    claimedAt: input.claimedAt,
    signal,
    renew: input.renew,
    ...(input.lostReason ? { lostReason: input.lostReason } : {}),
  })

  try {
    await input.execute(lease.signal, {
      ...(attempt > maxAttempts ? { givenUp: attemptsSpent(name, maxAttempts) } : {}),
      last: attempt >= maxAttempts,
    })
  } catch (error) {
    // No renewal goes out once the claim is handed back, and storage refuses one already sent.
    lease.stop()
    if (lease.lost) return

    // A worker that was stopped spent nothing.
    const stopped = stoppedByWorker(signal)
    const spent = !stopped && (input.spendsAttempt?.(error) ?? true)
    try {
      const handedBack = await input.handBack(
        stopped
          ? { spentAttempt: false }
          : {
              spentAttempt: spent,
              retryAfterMs:
                input.retryAfterMs?.(error) ?? backoffDelay(attempt - 1, RUN_RETRY_BACKOFF),
            }
      )

      // A claim the execution ended, as failed, has said all there is to say about its error. A
      // worker over its memory has said why already: its error is only the abort.
      if (handedBack && spent) {
        const message = `[SixbWorker] ${capitalized(name)} did not finish; it will be tried again.`
        if (signal.reason instanceof WorkerOutOfMemoryError) console.error(message)
        else console.error(message, error)
      }
    } catch (handBackError) {
      // Its lease runs out instead.
      console.error(`[SixbWorker] Could not hand back ${name}.`, handBackError, error)
    }
  } finally {
    lease.stop()
  }
}

function capitalized(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1)
}

export interface RunLease {
  /** Aborts when the worker stops or the lease is lost. */
  readonly signal: AbortSignal
  readonly lost: boolean
  stop(): void
}

export interface KeepLeaseInput {
  /** What the lease holds, as messages name it: "run 'r1'". */
  readonly name: string
  /** When the claim was sent, on this process's clock: the lease it took runs from then. */
  readonly claimedAt: number
  /** The worker's stop. */
  readonly signal: AbortSignal
  /** Extends the lease by `RUN_LEASE_MS`. False once another claim holds it. */
  renew(): Promise<boolean>
  /** Why the execution aborts once the lease is gone. Defaults to a {@link WorkerAbortError}. */
  lostReason?(): Error
}

/**
 * Renews a lease every third of it, and aborts the execution once the lease is gone: when a
 * renewal finds another token in its place, or when renewals have failed until the lease is nearly
 * over. Times are this process's own, measured from before each request, so they err early.
 */
export function keepLease(input: KeepLeaseInput): RunLease {
  const { name, claimedAt, signal } = input
  const lost = new AbortController()
  const stopped = new AbortController()

  const lose = () => {
    lost.abort(
      input.lostReason?.() ?? new WorkerAbortError(`[SixbWorker] Lost the lease of ${name}.`)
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
        console.error(`[SixbWorker] Could not renew the lease of ${name}; retrying.`, error)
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

/** A claim that resumed this many times without ending is not going to end by resuming. */
class RunAttemptsSpentError extends Error {
  readonly name = "RunAttemptsSpentError"

  constructor(name: string, attempts: number) {
    super(`[SixbWorker] ${capitalized(name)} was given up after ${attempts} attempts.`)
  }
}

function attemptsSpent(name: string, attempts: number): Error {
  return withFailureMessage(
    new RunAttemptsSpentError(name, attempts),
    `Its worker stopped ${attempts} times before it could finish.`
  )
}
