import { summarizeErrorMessage, withFailureMessage } from "../errors/internal"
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
import type { WorkWakeups, WorkWatch } from "../storage/work-wakeups"
import { ClaimWorker, withinLease } from "./claim-worker"
import { WorkerAbortError } from "./errors"

/** Where a worker claims its runs from: the run table itself. */
export interface RunClaimStorage<TRun> {
  getById(params: { readonly projectId: string; readonly id: string }): Promise<StoredClaim | null>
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
  /** What its runs are: the work it watches for, and how messages name them, "pipeline run 'r1'". */
  readonly kind: "sync" | "pipeline" | "projection" | "workflow"
  readonly runs: RunClaimStorage<TRun>
  /** Tells the worker when a run of its kind may be ready. Without it, it looks every second. */
  readonly wakeups?: WorkWakeups
  /** Where a run's durable execution is read. */
  readonly executions: Pick<ExecutionStorage, "getById">
  /** Runs this worker executes at once. Defaults to 1. */
  readonly concurrency?: number
  /** How many executions a run gets. Defaults to five. */
  readonly maxAttempts?: number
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
export abstract class RunClaimWorker<TRun extends ClaimedRun> extends ClaimWorker<TakenRun<TRun>> {
  protected readonly projectId: string
  private readonly kind: RunClaimWorkerConfig<TRun>["kind"]
  private readonly runs: RunClaimStorage<TRun>
  private readonly wakeups: WorkWakeups | undefined
  private readonly executions: Pick<ExecutionStorage, "getById">
  private readonly maxAttempts: number

  constructor(config: RunClaimWorkerConfig<TRun>) {
    super(config.concurrency)
    this.projectId = config.projectId
    this.kind = config.kind
    this.runs = config.runs
    this.wakeups = config.wakeups
    this.executions = config.executions
    this.maxAttempts = config.maxAttempts ?? RUN_MAX_ATTEMPTS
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

  protected override watch(onReady: () => void): WorkWatch | undefined {
    return this.wakeups?.watch({ projectId: this.projectId, topics: [this.kind], onReady })
  }

  protected claim(): Promise<TakenRun<TRun> | null> {
    return this.runs.claimNext({ projectId: this.projectId })
  }

  protected async hold(
    taken: TakenRun<TRun>,
    claimedAt: number,
    signal: AbortSignal
  ): Promise<void> {
    const { run } = taken
    const { execution } = run
    if (!execution) {
      throw new Error(`[SixbWorker] Run '${run.id}' was claimed without an execution.`)
    }

    const held = { projectId: this.projectId, id: run.id, executionToken: execution.token }
    return holdClaim({
      name: `${this.kind} run '${run.id}'`,
      claimedAt,
      signal,
      attempt: run.attempt,
      maxAttempts: this.maxAttempts,
      renew: () => this.runs.renew(held),
      handBack: (outcome) => this.runs.handBack({ ...held, ...outcome }),
      read: () => this.runs.getById(held),
      retryAfterMs: (error) => this.retryAfterMs(run, error),
      spendsAttempt: (error) => this.spendsAttempt(error),
      execute: (leased, { givenUp }) =>
        this.executeRun({ ...taken, execution, ...(givenUp ? { givenUp } : {}) }, leased),
    })
  }
}

/** What a claim holds, as storage has it now. Every claim that takes it counts one more attempt. */
export interface StoredClaim {
  readonly status: string
  readonly attempt: number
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
  /** The worker's stop. */
  readonly signal: AbortSignal
  /** The attempt the claim made. */
  readonly attempt: number
  /** Executions it gets. Defaults to five. */
  readonly maxAttempts?: number
  /** Extends the lease. False once this claim no longer holds it. */
  renew(): Promise<boolean>
  /** Lets go of the claim: spent when its execution failed, unspent when the worker stopped. */
  handBack(outcome: {
    readonly spentAttempt: boolean
    readonly retryAfterMs?: number
  }): Promise<boolean>
  /** What the claim holds, as it now is: a lost lease is explained by it. */
  read(): Promise<StoredClaim | null>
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
    if (lease.lost) {
      await explainLostLease(input, maxAttempts, lease)
      return
    }

    // A worker that was stopped spent nothing.
    const stopped = signal.aborted
    const spent = !stopped && (input.spendsAttempt?.(error) ?? true)
    const retryAfterMs = input.retryAfterMs?.(error) ?? backoffDelay(attempt - 1, RUN_RETRY_BACKOFF)
    try {
      const handedBack = await withinLease(
        input.handBack(stopped ? { spentAttempt: false } : { spentAttempt: spent, retryAfterMs }),
        name
      )

      // A claim the execution ended, as failed, has said all there is to say about its error.
      if (handedBack && spent) {
        const next =
          attempt >= maxAttempts
            ? "the next claim gives it up"
            : `attempt ${attempt + 1} at ${new Date(Date.now() + retryAfterMs).toISOString()}`
        logRetry(`${capitalized(name)} failed attempt ${attempt}; ${next}.`, error)
      }
    } catch (handBackError) {
      // Its lease runs out instead.
      console.error(`[SixbWorker] Could not hand back ${name}.`, handBackError, error)
    }
  } finally {
    lease.stop()
  }
}

/**
 * Says what became of a claim whose lease was lost. A refused renewal does not say why, so the row
 * does: another claim took it, or none did and its lease was over before the renewal came. One that
 * was cancelled, or is over, has nothing left to say.
 */
async function explainLostLease(
  input: HoldClaimInput,
  maxAttempts: number,
  lease: RunLease
): Promise<void> {
  const { name, attempt } = input
  const subject = `${capitalized(name)} lost its lease during attempt ${attempt}`

  const sayLapsed = (leaseEnds: Date) => {
    const next =
      attempt >= maxAttempts
        ? `the first claim after ${leaseEnds.toISOString()} gives it up`
        : `attempt ${attempt + 1} after ${leaseEnds.toISOString()}`
    logRetry(`${subject}; ${next}.`, "Its lease could not be renewed in time.")
  }

  if (lease.lostBy === "expiry") return sayLapsed(new Date(Date.now() + LEASE_MARGIN_MS))

  try {
    const stored = await withinLease(input.read(), name)
    if (stored?.status !== "running" && stored?.status !== "waiting") return
    if (stored.attempt === attempt) return sayLapsed(new Date())

    console.warn(`[SixbWorker] ${subject}; another claim took it.`)
  } catch (error) {
    console.error(`[SixbWorker] ${subject}, and storage could not say why.`, error)
  }
}

/** One line per attempt that will be tried again: the error's own stack says nothing more. */
function logRetry(what: string, reason: unknown): void {
  const message = summarizeErrorMessage(reason).replace(/\s+/g, " ").trim()
  const shown =
    message.length > RETRY_REASON_MAX ? `${message.slice(0, RETRY_REASON_MAX)}…` : message

  console.warn(`[SixbWorker] ${what} Reason: ${shown}`)
}

/** Enough of a reason to recognise it. */
const RETRY_REASON_MAX = 300

function capitalized(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1)
}

export interface RunLease {
  /** Aborts when the worker stops or the lease is lost. */
  readonly signal: AbortSignal
  readonly lost: boolean
  /** How the lease was lost: storage refused a renewal, or none landed before it was nearly over. */
  readonly lostBy: "refusal" | "expiry" | undefined
  stop(): void
}

export interface KeepLeaseInput {
  /** What the lease holds, as messages name it: "run 'r1'". */
  readonly name: string
  /** When the claim was sent, on this process's clock: the lease it took runs from then. */
  readonly claimedAt: number
  /** The worker's stop. */
  readonly signal: AbortSignal
  /** Extends the lease by `RUN_LEASE_MS`. False once this claim no longer holds it. */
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
  let lostBy: RunLease["lostBy"]

  const lose = (by: "refusal" | "expiry") => {
    lostBy ??= by
    lost.abort(
      input.lostReason?.() ?? new WorkerAbortError(`[SixbWorker] Lost the lease of ${name}.`)
    )
    stopped.abort()
  }

  let expiry: ReturnType<typeof setTimeout> | undefined
  const expireAfter = (since: number) => {
    clearTimeout(expiry)
    expiry = setTimeout(() => lose("expiry"), since + RUN_LEASE_MS - LEASE_MARGIN_MS - Date.now())
  }
  expireAfter(claimedAt)

  void (async () => {
    while (!stopped.signal.aborted) {
      await waitUnlessAborted(RENEW_EVERY_MS, stopped.signal)
      if (stopped.signal.aborted) return

      const sentAt = Date.now()
      try {
        if (!(await input.renew())) return lose("refusal")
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
    get lostBy() {
      return lostBy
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
