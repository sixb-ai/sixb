import type { ProjectionRunRecord } from "@sixb/core/storage"

/**
 * Attempts in a row that read nothing new, and committed nothing, before a replacement run counts as
 * stuck. One is not enough: an attempt a connection drop ends at its first read does neither.
 */
export const STUCK_AFTER_ATTEMPTS = 2

/** Such attempts in a row before a replacement run gives up. */
export const GIVE_UP_AFTER_ATTEMPTS = 5

/**
 * How long a replacement run must have got no further before it gives up, so an outage shorter than
 * this cannot end it, however quickly its attempts fail.
 */
export const GIVE_UP_AFTER_MS = 60 * 60_000

type StallRun = Pick<ProjectionRunRecord, "attempt" | "lastProgress" | "startedAt" | "queuedAt">

/** How long a replacement run has got no further, as the attempt now starting finds it. */
export interface ReplacementStall {
  /** Earlier attempts in a row that read nothing past what the run had read, and committed nothing. */
  readonly attempts: number
  /** Since when: the run's last progress, or its start when it has none. */
  readonly since: Date
}

/**
 * Every attempt reads its version again from the start, so it gets further only once it reads past
 * the run's last progress, or commits. Failed and crashed attempts count alike; one a deploy stopped
 * gives its attempt back, so it counts as none.
 */
export function replacementStall(run: StallRun): ReplacementStall {
  const last = run.lastProgress
  return {
    attempts: Math.max(run.attempt - 1 - (last?.attempt ?? 0), 0),
    since: last?.at ?? run.startedAt ?? run.queuedAt,
  }
}

/**
 * Whether a newer version's run may take over: the run has nothing worth finishing, because it has
 * never got anywhere, or it is stuck. A run that is getting on finishes.
 */
export function maySupersede(run: StallRun): boolean {
  return !run.lastProgress || replacementStall(run).attempts >= STUCK_AFTER_ATTEMPTS
}

/** Whether the run gives up: stuck for `GIVE_UP_AFTER_ATTEMPTS` attempts and an hour, at `now`. */
export function shouldGiveUp(run: StallRun, now: number): boolean {
  const stall = replacementStall(run)
  return stall.attempts >= GIVE_UP_AFTER_ATTEMPTS && now - stall.since.getTime() >= GIVE_UP_AFTER_MS
}
