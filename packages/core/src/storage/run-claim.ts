import { randomUUID } from "node:crypto"

/**
 * Who holds a running run: the token that fences every write to it, and until when the queue lease
 * behind that token is known to last.
 */
export interface RunExecution {
  readonly token: string
  readonly queueLeaseExpiresAt: Date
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
 * A run lost for this long is ended rather than brought back: whatever it was asked for is a week
 * old, and a lost job cannot be told from a stopped queue, so the bound sits past a long outage.
 */
const STALE_RUN_AFTER_MS = 7 * 24 * 60 * 60_000

export interface ClaimRunInput {
  readonly projectId: string
  readonly id: string
  /** The execution that takes the run, when the run can be taken. */
  readonly execution: RunExecution
  /** Defaults to now. */
  readonly claimedAt?: Date
}

/**
 * What a delivery found. `started` and `resumed` hand it the run. `held` means a live execution has
 * it until `ownedUntil`, so this delivery is a duplicate. `waiting` means the run has not started
 * and cannot until `sibling` ends. `settled` means nothing is left to do.
 */
export type RunClaim<TRun> =
  | { readonly outcome: "started" | "resumed"; readonly run: TRun }
  | { readonly outcome: "held"; readonly run: TRun; readonly ownedUntil: Date }
  | { readonly outcome: "waiting"; readonly run: TRun; readonly sibling: ClaimableRun }
  | { readonly outcome: "settled"; readonly run: TRun }

/** A run a claim took: the run as it now is, held by the claim's execution. */
export type TakenRun<TRun> = Extract<RunClaim<TRun>, { readonly outcome: "started" | "resumed" }>

export interface ClaimNextRunInput {
  readonly projectId: string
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

/**
 * What the recovery pass asks a store: the runs no delivery can be counted on to reach. Stores answer
 * from their status index, so a project with nothing lost reads no rows, however many runs it keeps.
 */
export interface ListLostRunsInput {
  readonly projectId: string
  /** Older than this, a queued run's job should have started it. */
  readonly queuedBefore: Date
  /** A running run whose lease ended by this has lost its execution. */
  readonly lapsedBy: Date
  /** A running run with no lease, started before this, belongs to an older version that is gone. */
  readonly orphanedBefore: Date
  readonly limit: number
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
  return { token: randomUUID(), queueLeaseExpiresAt: new Date(now.getTime() + RUN_LEASE_MS) }
}

type ClaimCandidate = ClaimableRun & {
  readonly projectId: string
  readonly queuedAt: Date
  readonly availableAt?: Date
}

/**
 * `claimNext`'s candidates, over rows held in memory: queued runs, and running runs whose lease
 * ended, unless a hand-back holds them back. Oldest first. Stores that query say the same in SQL.
 */
export function selectClaimCandidates<TRun extends ClaimCandidate>(
  runs: Iterable<TRun>,
  projectId: string,
  now: Date
): readonly TRun[] {
  return [...runs]
    .filter(
      (run) =>
        run.projectId === projectId &&
        (run.availableAt === undefined || run.availableAt.getTime() <= now.getTime()) &&
        (run.status === "queued" ||
          (run.status === "running" &&
            run.execution !== undefined &&
            run.execution.queueLeaseExpiresAt.getTime() <= now.getTime()))
    )
    .sort(
      (left, right) =>
        left.queuedAt.getTime() - right.queuedAt.getTime() || left.id.localeCompare(right.id)
    )
}

export type RunClaimPlan<TRun> =
  | {
      readonly take: true
      readonly outcome: "started" | "resumed"
      /** A woken run stays `waiting` until its resume has checked what woke it. */
      readonly status: "running" | "waiting"
      readonly startedAt: Date
      readonly attempt: number
      readonly execution: RunExecution
    }
  | { readonly take: false; readonly claim: RunClaim<TRun> }

/** What a store writes when a claim takes a run. */
export type TakeRunPlan = Extract<RunClaimPlan<ClaimableRun>, { readonly take: true }>

/** Until when an execution may be holding a running run. */
function runHeldUntil(run: ClaimableRun): Date | undefined {
  if (run.execution) return run.execution.queueLeaseExpiresAt
  return run.startedAt && new Date(run.startedAt.getTime() + ORPHANED_RUN_AFTER_MS)
}

/**
 * Whether a running run has no execution, and has not for long enough to be lost. Every execution
 * leaves one on the run, and a hand-back only lets its lease lapse, so this is an older version's.
 */
export function isOrphanedRun(run: ClaimableRun, now: Date): boolean {
  const heldUntil = runHeldUntil(run)
  return (
    run.status === "running" &&
    run.execution === undefined &&
    heldUntil !== undefined &&
    heldUntil.getTime() <= now.getTime()
  )
}

/**
 * The one decision every delivery of a run makes, in the transaction that holds the run: `queued`
 * starts, `running` resumes under a new token once nothing holds it, a due `waiting` run is taken
 * as it waits, and anything else is over. A run keeps the time it first started across resumes. An
 * orphaned run is not resumed: nothing says what its old worker did, so only the recovery pass
 * ends it.
 *
 * `sibling` is a run this one must not overlap. It waits for that run to end, and a trigger that
 * arrives meanwhile joins it, since it has not started.
 */
export function planRunClaim<TRun extends ClaimableRun>(
  run: TRun,
  input: Pick<ClaimRunInput, "execution" | "claimedAt">,
  sibling?: ClaimableRun
): RunClaimPlan<TRun> {
  const now = input.claimedAt ?? new Date()

  if (isDueRun(run, now)) return planWokenRunClaim(run, input.execution, now)

  if ((run.status !== "queued" && run.status !== "running") || isOrphanedRun(run, now)) {
    return { take: false, claim: { outcome: "settled", run } }
  }

  // A sibling with no execution was started by an older version, which never promised this rule.
  if (run.status === "queued" && sibling?.execution) {
    return { take: false, claim: { outcome: "waiting", run, sibling } }
  }

  const heldUntil = runHeldUntil(run)
  if (run.status === "running" && heldUntil && heldUntil.getTime() > now.getTime()) {
    return { take: false, claim: { outcome: "held", run, ownedUntil: heldUntil } }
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
function planWokenRunClaim<TRun extends ClaimableRun>(
  run: TRun,
  execution: RunExecution,
  now: Date
): RunClaimPlan<TRun> {
  const heldUntil = run.execution?.queueLeaseExpiresAt
  if (heldUntil && heldUntil.getTime() > now.getTime()) {
    return { take: false, claim: { outcome: "held", run, ownedUntil: heldUntil } }
  }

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

/** Whether a lost run has been lost for so long that it should end, not go on. */
export function isStaleRun(run: Omit<LostRunCandidate, "projectId">, now: Date): boolean {
  return isStaleSince(lostSince(run), now)
}

/** Whether what a run was waiting for, since `since`, is too old to happen now. */
export function isStaleSince(since: Date | number, now: Date): boolean {
  return now.getTime() - since.valueOf() >= STALE_RUN_AFTER_MS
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

function isLostRun(run: LostRunCandidate, input: ListLostRunsInput): boolean {
  if (run.status === "queued") {
    const since = run.roomSince ?? run.queuedAt
    return since !== undefined && since.getTime() <= input.queuedBefore.getTime()
  }
  if (run.status !== "running") return false

  if (run.execution) return run.execution.queueLeaseExpiresAt.getTime() <= input.lapsedBy.getTime()

  return run.startedAt !== undefined && run.startedAt.getTime() <= input.orphanedBefore.getTime()
}

function lostSince(run: Omit<LostRunCandidate, "projectId">): number {
  if (run.status === "queued" && run.roomSince) return run.roomSince.valueOf()

  return (run.execution?.queueLeaseExpiresAt ?? run.startedAt ?? run.queuedAt ?? 0).valueOf()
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
  return !run.execution || run.execution.queueLeaseExpiresAt.getTime() <= now.getTime()
}

/** A cancel with no token comes from outside, and ends the run for whichever execution holds it. */
export function mayFinishRun(
  run: Pick<ClaimableRun, "execution">,
  input: { readonly status: string; readonly executionToken?: string }
): boolean {
  if (input.status === "cancelled" && input.executionToken === undefined) return true
  return holdsRun(run, input.executionToken)
}
