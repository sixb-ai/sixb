import { randomUUID } from "node:crypto"
import type { JsonValue } from "../../json"
import { type BackoffPolicy, backoffDelay } from "../../shared/backoff"
import { RUN_LEASE_MS } from "../run-claim"
import type { ClaimedJob, JobRecord, JobRef, PutJobInput } from "./types"

// Every decision a job store makes, over the row it holds locked. Stores differ only in how they
// find and write rows, and in whose clock `now` is: the database's for PostgreSQL, this process's
// for SQLite and in memory.

/** Executions a job gets. Its last failed attempt, or a claim after it, fails it for good. */
export const JOB_MAX_ATTEMPTS = 5

/** How long a finished job is kept: a put without `replace` leaves it alone until then. */
export const JOB_RETENTION_MS = 24 * 60 * 60_000

/** Finished jobs a purge deletes per statement. */
export const JOB_PURGE_BATCH = 1_000

/** How long a failed attempt waits, from its first: one second, doubling, at most a minute. */
const JOB_RETRY_BACKOFF: BackoffPolicy = { initialMs: 1_000, maxMs: 60_000 }

/** A finished job old enough to purge, which a put treats as absent. */
export function isPurgeableJob(job: JobRecord, now: Date): boolean {
  return (
    job.finishedAt !== undefined && job.finishedAt.getTime() + JOB_RETENTION_MS <= now.getTime()
  )
}

/** The row a put writes, or null when the key's job stays as it is. */
export function planJobPut(
  existing: JobRecord | null,
  input: PutJobInput,
  now: Date
): JobRecord | null {
  const availableAt = new Date(now.getTime() + (input.delayMs ?? 0))
  if (!existing || isPurgeableJob(existing, now)) return asked(input, input.payload, availableAt)
  if (!input.replace) return null
  if (input.replace === "failed" && existing.state !== "failed") return null

  if (existing.state === "running") {
    return { ...existing, replacement: { payload: input.payload, availableAt } }
  }
  return asked(input, input.payload, availableAt)
}

/** Whether a claim at `now` may take the job. */
export function isClaimableJob(job: JobRecord, now: Date): boolean {
  if (job.state === "waiting") return job.availableAt.getTime() <= now.getTime()
  return job.state === "running" && job.execution!.leaseExpiresAt.getTime() <= now.getTime()
}

export interface JobClaimPlan {
  /** Whether the claim holds the job now. */
  readonly take: boolean
  readonly job: JobRecord
}

/**
 * What a claim writes for a job `isClaimableJob` allowed: the job under a new token, or the row it
 * leaves instead. A lapsed job with a replacement waits as the replacement, which a later claim
 * takes once its time comes. A job that has used its attempts is taken past them, given up: its
 * worker runs nothing, lets its kind say why, and fails it.
 */
export function planJobClaim(job: JobRecord, now: Date): JobClaimPlan {
  if (job.replacement) {
    const replaced = waitAsReplacement(job)
    if (!isClaimableJob(replaced, now)) return { take: false, job: replaced }
    return planJobClaim(replaced, now)
  }

  return {
    take: true,
    job: {
      ...withoutClaim(job),
      state: "running",
      attempt: job.attempt + 1,
      execution: { token: randomUUID(), leaseExpiresAt: jobLeaseFrom(now) },
    },
  }
}

export function claimedJob(job: JobRecord): ClaimedJob {
  const { projectId, kind, key, payload, attempt, execution } = job
  if (!execution) throw new Error(`[Sixb] Job '${kind}' '${key}' was claimed without a lease.`)
  return {
    projectId,
    kind,
    key,
    payload,
    attempt,
    execution,
    ...(attempt > JOB_MAX_ATTEMPTS
      ? { givenUp: `Its worker stopped ${JOB_MAX_ATTEMPTS} times before it could finish.` }
      : {}),
  }
}

/** When a lease taken or renewed at `now` ends: a job's lease is a run's. */
export function jobLeaseFrom(now: Date): Date {
  return new Date(now.getTime() + RUN_LEASE_MS)
}

/** Whether `token` holds the job: only its holder may renew it or let it go. */
export function holdsJob(job: JobRecord, token: string): boolean {
  return job.state === "running" && job.execution?.token === token
}

export type JobRelease =
  | { readonly type: "complete" }
  | { readonly type: "retry"; readonly error: string; readonly delayMs?: number }
  | { readonly type: "handBack" }

/** The row a holder's release writes. A replacement waits in the job's place, however it ends. */
export function planJobRelease(job: JobRecord, release: JobRelease, now: Date): JobRecord {
  if (job.replacement) return waitAsReplacement(job)

  switch (release.type) {
    case "complete":
      return finished(job, "done", now)
    case "handBack":
      return { ...withoutClaim(job), state: "waiting", attempt: job.attempt - 1, availableAt: now }
    case "retry": {
      if (job.attempt >= JOB_MAX_ATTEMPTS) return finished(job, "failed", now, release.error)

      const delayMs = release.delayMs ?? backoffDelay(job.attempt - 1, JOB_RETRY_BACKOFF)
      return {
        ...withoutClaim(job),
        state: "waiting",
        availableAt: new Date(now.getTime() + delayMs),
        error: release.error,
      }
    }
  }
}

/** A job as a put asks for it. */
function asked(ref: JobRef, payload: JsonValue, availableAt: Date): JobRecord {
  const { projectId, kind, key } = ref
  return { projectId, kind, key, payload, state: "waiting", availableAt, attempt: 0 }
}

function waitAsReplacement(job: JobRecord): JobRecord {
  const { payload, availableAt } = job.replacement!
  return asked(job, payload, availableAt)
}

function finished(job: JobRecord, state: "done" | "failed", now: Date, error?: string): JobRecord {
  return {
    ...withoutClaim(job),
    state,
    finishedAt: now,
    ...(error === undefined ? {} : { error }),
  }
}

/** The job without what its last claim and attempt left on it. */
function withoutClaim(job: JobRecord): JobRecord {
  const { projectId, kind, key, payload, state, availableAt, attempt } = job
  return { projectId, kind, key, payload, state, availableAt, attempt }
}
