import { randomUUID } from "node:crypto"
import type { SixbFailure } from "../errors/types"
import type { WorkerSize } from "../workers/sizes"

/** Who holds a running run: the token that fences every write to it, and until when its lease lasts. */
export interface RunExecution {
  readonly token: string
  readonly leaseExpiresAt: Date
}

/**
 * How long a claim holds a run, on the store's clock. Its worker renews it well before then; once a
 * worker stops renewing, the next claim takes the run.
 */
export const RUN_LEASE_MS = 60_000

/**
 * A run from before runs held a lease shows nothing that says whether a worker still has it. It is
 * left alone for this long, far past what a deploy takes to replace its workers, and then counts
 * as lost. A longer run on a worker of that older version would be lost with it.
 */
export const ORPHANED_RUN_AFTER_MS = 24 * 60 * 60_000

/**
 * A run lost for this long, queued or with a lapsed lease, is ended rather than brought back:
 * whatever it was asked for is a week old. The bound sits past a long outage of the workers. No
 * claim takes such a run, so workers back from that outage leave it to the sweeper.
 */
export const STALE_RUN_AFTER_MS = 7 * 24 * 60 * 60_000

/** A run a claim took: the run as it now is, held by the claim's execution. */
export interface TakenRun<TRun> {
  /** `started` from the queue, or `resumed` after an execution that ended or lost its lease. */
  readonly outcome: "started" | "resumed"
  readonly run: TRun
}

export interface ClaimNextRunInput {
  readonly projectId: string
  /** Takes only runs of this size, where runs have one (syncs and pipelines). */
  readonly size?: WorkerSize
  /**
   * Takes only runs no execution has spent an attempt on: a worker that holds anything leaves
   * retries to a fresh one, so a run that took its worker down can't take others with it twice.
   */
  readonly firstTryOnly?: boolean
}

export interface CountReadyInput {
  readonly projectId: string
  /** Work ready at least this long counts in `waited` too. */
  readonly waitedMs: number
}

/**
 * The work of one size a claim would take now, as the orchestrator reads it to start workers. Work
 * with no size counts as `small`.
 */
export interface ReadyCount {
  readonly size: WorkerSize
  /** Ready now. A group whose runs go one at a time, such as a sync's, counts once. */
  readonly count: number
  /** Of those, ready for at least `waitedMs`: what the workers already running have left. */
  readonly waited: number
  /** Of those, retries: work an execution already spent an attempt on, which a worker holds alone. */
  readonly retries: number
  /** When the longest-ready became ready. */
  readonly oldest: Date
}

export interface RenewRunInput {
  readonly projectId: string
  readonly id: string
  readonly executionToken: string
}

export interface HandBackRunInput {
  readonly projectId: string
  readonly id: string
  readonly executionToken: string
  /**
   * False hands the run back as if this execution had not happened: a worker stopping for a deploy
   * must not use up the attempts a run has against crashes and failures.
   */
  readonly spentAttempt: boolean
  /** How long the run waits before a claim may take it again. Defaults to 0. */
  readonly retryAfterMs?: number
}

/** When a run counts as lost to the sweeper, on the sweeper's clock. */
export interface LostRunBounds {
  /** A run still queued since before this was never claimed in time. */
  readonly queuedBefore: Date
  /** A running run whose lease ended by this has lost its execution. */
  readonly lapsedBy: Date
  /** A running run with no lease, started before this, belongs to an older version that is gone. */
  readonly orphanedBefore: Date
}

/**
 * What the sweeper asks a store: the runs it ends. Stores answer from their status index, so a
 * project with nothing lost reads no rows, however many runs it keeps.
 */
export interface ListLostRunsInput extends LostRunBounds {
  readonly projectId: string
  readonly limit: number
}

/**
 * Ends a run `listLost` returned, as `finish` with `cancelled` does, but only while it is still
 * lost by the same bounds: a claim that took it in between keeps it.
 */
export interface CancelLostRunInput {
  readonly projectId: string
  readonly id: string
  readonly lost: LostRunBounds
  readonly error: SixbFailure<"runtime.cancelled">
}

export interface ClaimableRun {
  readonly id: string
  readonly status: string
  readonly startedAt?: Date
  readonly attempt: number
  readonly execution?: RunExecution
  /**
   * Only a workflow run waits. Whatever ends its wait makes it due (`wakeAt`), and a claim then
   * takes it while it still waits: its resume checks what woke it before the run goes on.
   */
  readonly wait?: { readonly wakeAt?: Date }
}

/** Whether a waiting run is due, on the store's clock: the one kind of waiting run a claim takes. */
export function isDueRun(run: Pick<ClaimableRun, "status" | "wait">, now: Date): boolean {
  const wakeAt = run.wait?.wakeAt
  return run.status === "waiting" && wakeAt !== undefined && wakeAt.getTime() <= now.getTime()
}

/** The execution a claim made at `now`, on the store's clock, gives the run it takes. */
export function newRunExecution(now: Date): RunExecution {
  return { token: randomUUID(), leaseExpiresAt: new Date(now.getTime() + RUN_LEASE_MS) }
}

type ClaimCandidate = ClaimableRun & {
  readonly projectId: string
  /** Only sync and pipeline runs have one. */
  readonly size?: WorkerSize
  readonly queuedAt: Date
  readonly availableAt?: Date
}

export interface ClaimCandidateOptions {
  /**
   * Set for projection runs: the sweeper ends only their queued runs, so a claim resumes a running
   * one however long ago its lease lapsed, and releases what it staged.
   */
  readonly resumesLapsedRuns?: boolean
}

/**
 * `claimNext`'s candidates, over rows held in memory: queued runs, and running runs whose lease
 * ended, unless a hand-back holds them back. Oldest first. A run the sweeper ends
 * (`STALE_RUN_AFTER_MS`) is no candidate. Stores that query say the same in SQL.
 */
export function selectClaimCandidates<TRun extends ClaimCandidate>(
  runs: Iterable<TRun>,
  input: ClaimNextRunInput,
  now: Date,
  options: ClaimCandidateOptions = {}
): readonly TRun[] {
  const { projectId } = input
  const stale = now.getTime() - STALE_RUN_AFTER_MS
  const leaseEnded = (run: TRun) =>
    run.execution !== undefined && run.execution.leaseExpiresAt.getTime() <= now.getTime()
  const lapsedLongAgo = (run: TRun) =>
    !options.resumesLapsedRuns &&
    run.execution !== undefined &&
    run.execution.leaseExpiresAt.getTime() <= stale

  return [...runs]
    .filter(
      (run) =>
        run.projectId === projectId &&
        isClaimableBy(run, input) &&
        (run.availableAt === undefined || run.availableAt.getTime() <= now.getTime()) &&
        ((run.status === "queued" && run.queuedAt.getTime() > stale) ||
          (run.status === "running" && leaseEnded(run) && !lapsedLongAgo(run)))
    )
    .sort(
      (left, right) =>
        left.queuedAt.getTime() - right.queuedAt.getTime() || left.id.localeCompare(right.id)
    )
}

/**
 * Whether `input`'s size and first-try rule let it take `run`, whatever state the run is in. A due
 * waiting workflow run starts its attempts over at each park, so it is on its first try until a
 * claim of it is handed back spent: it then keeps that claim's execution and its attempt.
 */
export function isClaimableBy(
  run: {
    readonly size?: WorkerSize
    readonly attempt: number
    readonly status?: string
    readonly execution?: RunExecution
  },
  input: Pick<ClaimNextRunInput, "size" | "firstTryOnly">
): boolean {
  if (input.firstTryOnly && isRetry(run)) return false
  return input.size === undefined || run.size === undefined || run.size === input.size
}

/** Whether an execution already spent an attempt on `run`: what a claim for first tries leaves. */
export function isRetry(run: {
  readonly attempt: number
  readonly status?: string
  readonly execution?: RunExecution
}): boolean {
  if (run.status === "waiting") return run.execution !== undefined && run.attempt > 0
  return run.attempt > 0
}

/** One item a claim would take, as `tallyReady` counts it. */
export interface ReadyItem {
  readonly size?: WorkerSize
  /** Items of one group count once: they go one at a time. */
  readonly group: string
  readonly readySince: Date
  /** An execution already spent an attempt on it. */
  readonly retry: boolean
}

/** `countReady` over items held in memory; stores that query say the same in SQL. */
export function tallyReady(
  items: Iterable<ReadyItem>,
  input: Pick<CountReadyInput, "waitedMs">,
  now: Date
): readonly ReadyCount[] {
  const waitedBy = now.getTime() - input.waitedMs
  const sizes = new Map<
    WorkerSize,
    { groups: Set<string>; waited: Set<string>; retries: Set<string>; oldest: number }
  >()

  for (const item of items) {
    const size = item.size ?? "small"
    const since = item.readySince.getTime()
    const tally = sizes.get(size) ?? {
      groups: new Set(),
      waited: new Set(),
      retries: new Set(),
      oldest: since,
    }
    tally.groups.add(item.group)
    if (since <= waitedBy) tally.waited.add(item.group)
    if (item.retry) tally.retries.add(item.group)
    tally.oldest = Math.min(tally.oldest, since)
    sizes.set(size, tally)
  }

  return [...sizes]
    .map(([size, tally]) => ({
      size,
      count: tally.groups.size,
      waited: tally.waited.size,
      retries: tally.retries.size,
      oldest: new Date(tally.oldest),
    }))
    .sort((left, right) => left.oldest.getTime() - right.oldest.getTime())
}

/** Counts of one kind's tables as one: by size, summed, oldest first. */
export function mergeReadyCounts(lists: readonly (readonly ReadyCount[])[]): readonly ReadyCount[] {
  const sizes = new Map<WorkerSize, ReadyCount>()

  for (const ready of lists.flat()) {
    const seen = sizes.get(ready.size)
    sizes.set(
      ready.size,
      seen
        ? {
            size: ready.size,
            count: seen.count + ready.count,
            waited: seen.waited + ready.waited,
            retries: seen.retries + ready.retries,
            oldest: seen.oldest < ready.oldest ? seen.oldest : ready.oldest,
          }
        : ready
    )
  }

  return [...sizes.values()].sort((left, right) => left.oldest.getTime() - right.oldest.getTime())
}

/**
 * When a run or job became ready: the latest of when it was queued, when its hand-back's delay
 * ended, and when its last lease did.
 */
export function readySince(item: {
  readonly queuedAt?: Date
  readonly availableAt?: Date
  readonly execution?: RunExecution
}): Date {
  const times = [item.queuedAt, item.availableAt, item.execution?.leaseExpiresAt]
    .filter((time): time is Date => time !== undefined)
    .map((time) => time.getTime())
  return new Date(times.length === 0 ? 0 : Math.max(...times))
}

/**
 * `countReady` over runs held in memory: each candidate `claimNext` would take, as
 * `planRunClaim` decides it beside its running sibling.
 */
export function countReadyRuns<TRun extends ClaimCandidate>(
  runs: Iterable<TRun>,
  input: CountReadyInput,
  now: Date,
  options: ClaimCandidateOptions & {
    /** The group whose runs go one at a time, such as a run's sync. */
    readonly groupOf?: (run: TRun) => string
    /** The running run `run` must not overlap. */
    readonly runningSibling?: (run: TRun) => ClaimableRun | undefined
  } = {}
): readonly ReadyCount[] {
  const claim = { execution: newRunExecution(now), claimedAt: now }
  const ready = selectClaimCandidates(runs, input, now, options).filter(
    (run) => planRunClaim(run, claim, options.runningSibling?.(run)).take
  )

  return tallyReady(
    ready.map((run) => ({
      ...(run.size ? { size: run.size } : {}),
      group: options.groupOf?.(run) ?? run.id,
      readySince: readySince(run),
      retry: run.attempt > 0,
    })),
    input,
    now
  )
}

/** What a store writes when a claim takes a run. */
export interface TakeRunPlan {
  readonly take: true
  readonly outcome: "started" | "resumed"
  /** A due run stays `waiting` until its resume has checked what it waits on. */
  readonly status: "running" | "waiting"
  readonly startedAt: Date
  readonly attempt: number
  readonly execution: RunExecution
}

/** Whether a claim takes the run, and what it writes when it does. */
export type RunClaimPlan = TakeRunPlan | { readonly take: false }

/** Until when an execution may be holding a running run. */
function runHeldUntil(run: ClaimableRun): Date | undefined {
  if (run.execution) return run.execution.leaseExpiresAt
  return run.startedAt && new Date(run.startedAt.getTime() + ORPHANED_RUN_AFTER_MS)
}

/**
 * Whether a running run has no execution, and has not for long enough to be lost. Every execution
 * leaves one on the run, and a hand-back only lets its lease lapse, so this is an older version's.
 */
function isOrphanedRun(run: ClaimableRun, now: Date): boolean {
  const heldUntil = runHeldUntil(run)
  return (
    run.status === "running" &&
    run.execution === undefined &&
    heldUntil !== undefined &&
    heldUntil.getTime() <= now.getTime()
  )
}

/**
 * The one decision every claim of a run makes, in the transaction that holds the run: `queued`
 * starts, `running` resumes under a new token once nothing holds it, a due `waiting` run is taken
 * as it waits, and anything else is over. A run keeps the time it first started across resumes. An
 * orphaned run is not resumed: nothing says what its old worker did, so only the recovery pass
 * ends it.
 *
 * `sibling` is a run this one must not overlap: a queued run waits for it to end.
 */
export function planRunClaim(
  run: ClaimableRun,
  input: { readonly execution: RunExecution; readonly claimedAt: Date },
  sibling?: ClaimableRun
): RunClaimPlan {
  const now = input.claimedAt

  if (isDueRun(run, now)) return planWokenRunClaim(run, input.execution, now)

  if ((run.status !== "queued" && run.status !== "running") || isOrphanedRun(run, now)) {
    return { take: false }
  }

  // A sibling with no execution was started by an older version, which never promised this rule.
  if (run.status === "queued" && sibling?.execution) return { take: false }

  const heldUntil = runHeldUntil(run)
  if (run.status === "running" && heldUntil && heldUntil.getTime() > now.getTime()) {
    return { take: false }
  }

  return {
    take: true,
    outcome: run.status === "queued" ? "started" : "resumed",
    status: "running",
    startedAt: run.status === "queued" ? now : (run.startedAt ?? now),
    attempt: run.attempt + 1,
    execution: input.execution,
  }
}

/**
 * A park ends the run's execution, so a due run that has one is held, or was by a claim whose
 * lease ended. Its attempts start over at each park: only the tries at this resume count.
 */
function planWokenRunClaim(run: ClaimableRun, execution: RunExecution, now: Date): RunClaimPlan {
  const heldUntil = run.execution?.leaseExpiresAt
  if (heldUntil && heldUntil.getTime() > now.getTime()) return { take: false }

  return {
    take: true,
    outcome: "resumed",
    status: "waiting",
    startedAt: run.startedAt ?? now,
    attempt: run.execution ? run.attempt + 1 : 1,
    execution,
  }
}

type LostRunCandidate = ClaimableRun & {
  readonly projectId: string
  readonly queuedAt?: Date
  /**
   * For a queued run that waits its turn behind others: since when it has had room to start. It
   * is lost, and goes stale, from then, not from when it was queued.
   */
  readonly roomSince?: Date
}

/**
 * `listLost`, over rows held in memory. Running runs come first, longest lost first: a queued run
 * may only be waiting for its sibling, and however many of those there are, they must not keep a
 * lost run from being looked at. Stores that query say the same in their own language.
 */
export function selectLostRuns<TRun extends LostRunCandidate>(
  runs: Iterable<TRun>,
  input: ListLostRunsInput
): readonly TRun[] {
  return [...runs]
    .filter((run) => run.projectId === input.projectId && isLostRun(run, input))
    .sort(
      (left, right) =>
        Number(right.status === "running") - Number(left.status === "running") ||
        lostSince(left) - lostSince(right)
    )
    .slice(0, input.limit)
}

/** Whether the sweeper ends `run`: the rule `listLost` and `cancelLost` share. */
export function isLostRun(run: Omit<LostRunCandidate, "projectId">, input: LostRunBounds): boolean {
  if (run.status === "queued") {
    const since = run.roomSince ?? run.queuedAt
    return since !== undefined && since.getTime() <= input.queuedBefore.getTime()
  }
  if (run.status !== "running") return false

  if (run.execution) return run.execution.leaseExpiresAt.getTime() <= input.lapsedBy.getTime()

  return run.startedAt !== undefined && run.startedAt.getTime() <= input.orphanedBefore.getTime()
}

function lostSince(run: Omit<LostRunCandidate, "projectId">): number {
  if (run.status === "queued" && run.roomSince) return run.roomSince.valueOf()

  return (run.execution?.leaseExpiresAt ?? run.startedAt ?? run.queuedAt ?? 0).valueOf()
}

/** What the in-memory stores keep of a claim on a run. */
interface LeasedRun {
  readonly attempt: number
  readonly execution?: RunExecution
  readonly availableAt?: Date
}

/**
 * `renew` over a run held in memory, which the caller found held by the token: the run with its
 * lease extended, or undefined once the lease has ended. A hand-back ends it, so a renewal that
 * lands after one finds nothing to hold.
 */
export function renewedRun<TRun extends LeasedRun>(run: TRun, now = Date.now()): TRun | undefined {
  if (!run.execution || run.execution.leaseExpiresAt.getTime() <= now) return undefined
  return { ...run, execution: { ...run.execution, leaseExpiresAt: new Date(now + RUN_LEASE_MS) } }
}

/** `handBack` over a run held in memory, which the caller found held by the token. */
export function handedBackRun<TRun extends LeasedRun>(
  run: TRun,
  input: Pick<HandBackRunInput, "spentAttempt" | "retryAfterMs">,
  now = Date.now()
): TRun {
  return {
    ...run,
    ...(run.execution ? { execution: { ...run.execution, leaseExpiresAt: new Date(now) } } : {}),
    availableAt: new Date(now + (input.retryAfterMs ?? 0)),
    attempt: input.spentAttempt ? run.attempt : run.attempt - 1,
  }
}

/**
 * `cancelLost` over a run held in memory: `cancel` ends it only while it is still lost. Read and
 * ended with no `await` between, so no claim can take the run in between.
 */
export function cancelLostRun<TRun extends Omit<LostRunCandidate, "projectId">, T>(
  run: TRun | undefined,
  lost: LostRunBounds,
  cancel: (run: TRun) => T
): T | null {
  return run && isLostRun(run, lost) ? cancel(run) : null
}

/**
 * Only the execution that holds a run may write to it. A write with no token comes from outside any
 * execution, so it needs a run nothing holds. `now` is when the write happens.
 */
export function holdsRun(
  run: Pick<ClaimableRun, "execution">,
  token: string | undefined,
  now: Date = new Date()
): boolean {
  if (token !== undefined) return run.execution?.token === token
  return !run.execution || run.execution.leaseExpiresAt.getTime() <= now.getTime()
}

/** A cancel with no token comes from outside, and ends the run for whichever execution holds it. */
export function mayFinishRun(
  run: Pick<ClaimableRun, "execution">,
  input: { readonly status: string; readonly executionToken?: string }
): boolean {
  if (input.status === "cancelled" && input.executionToken === undefined) return true
  return holdsRun(run, input.executionToken)
}
