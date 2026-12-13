import type { JsonValue } from "../../json"
import type { WorkerSize } from "../../workers/sizes"
import type { CountReadyInput, ReadyCount } from "../run-claim"

/**
 * `waiting` until a claim takes it, then `running` under that claim's lease. It ends `done`, or
 * `failed` once its attempts are spent, and is kept so for a day.
 */
export type JobState = "waiting" | "running" | "done" | "failed"

/** One job: a kind, and a key that makes each piece of work of that kind one row. */
export interface JobRef {
  readonly projectId: string
  readonly kind: string
  readonly key: string
}

/** Who holds a running job, and until when on the store's clock. */
export interface JobExecution {
  readonly token: string
  readonly leaseExpiresAt: Date
}

export interface JobRecord extends JobRef {
  readonly payload: JsonValue
  readonly state: JobState
  /** From then on a claim may take it. */
  readonly availableAt: Date
  /** Claims so far. A replace starts again at 0. */
  readonly attempt: number
  /** Set while it runs. */
  readonly execution?: JobExecution
  /** What a replace asked for while it ran: once its claim lets go, it waits as this. */
  readonly replacement?: JobReplacement
  /** Why its last attempt failed. */
  readonly error?: string
  /** Set once it is done or failed. */
  readonly finishedAt?: Date
}

export interface JobReplacement {
  readonly payload: JsonValue
  readonly availableAt: Date
}

export interface PutJobInput extends JobRef {
  readonly payload: JsonValue
  /** How long before a claim may take it, on the store's clock. Defaults to 0. */
  readonly delayMs?: number
  /**
   * Asks again for a job the key holds already, with this payload: `true` whatever its state,
   * `"failed"` only once it failed for good; see `JobStorage.put`.
   */
  readonly replace?: boolean | "failed"
}

export interface ClaimNextJobInput {
  readonly projectId: string
  /** The kinds the claimer runs. */
  readonly kinds: readonly string[]
  /**
   * Takes only jobs matching one of these sizes. Jobs count as `small`: omitted or containing
   * `"small"` claims normally; any other array returns `null`.
   */
  readonly sizes?: readonly WorkerSize[]
}

export interface CountReadyJobsInput extends CountReadyInput {
  /** The kinds one worker claims. */
  readonly kinds: readonly string[]
}

/** A job a claim took, held under its execution's token. */
export interface ClaimedJob extends JobRef {
  readonly payload: JsonValue
  /** This claim's attempt, from 1. */
  readonly attempt: number
  readonly execution: JobExecution
  /**
   * Set when the job has used its attempts, its workers lost before any could finish it: the claim
   * runs nothing, and its release fails the job with this.
   */
  readonly givenUp?: string
}

export interface JobLeaseInput extends JobRef {
  readonly executionToken: string
}

export interface RetryJobInput extends JobLeaseInput {
  /** Why the attempt failed: what the job keeps once it has failed for good. */
  readonly error: string
  /** How long it waits before its next attempt, instead of its backoff. */
  readonly delayMs?: number
}

/**
 * Work that belongs to no run, such as an index to refresh or a file to render. A job is claimed,
 * leased and handed back as a run is, with times on the store's clock. Every write after the claim
 * names the claim's token, and answers false once that token no longer holds the job.
 */
export interface JobStorage {
  /**
   * Asks for a job. A key holds one job at a time:
   *
   * | The key holds | Without `replace` | With `replace` |
   * | --- | --- | --- |
   * | nothing, or a job finished a day ago | the job | the job |
   * | a waiting job | it, unchanged | the job, in its place |
   * | a running job | it, unchanged | it, with the job as its replacement |
   * | a job finished within a day | it, unchanged | the job, waiting again |
   *
   * A replaced job starts again at attempt 0. `replace: "failed"` is for work that stays wanted
   * until it is done, such as changes that wait in an inbox, whose asker asks on a rhythm: it
   * takes a failed job's place, and leaves every other job as a put without `replace` does.
   */
  put(input: PutJobInput): Promise<void>
  get(input: JobRef): Promise<JobRecord | null>
  /**
   * Takes the oldest ready job of these kinds: a waiting job whose time has come, or a running job
   * whose lease ended. A job that has used its attempts comes back `givenUp`, for its worker to fail.
   */
  claimNext(input: ClaimNextJobInput): Promise<ClaimedJob | null>
  /** What `claimNext` would take now, as the orchestrator reads it to start workers. Jobs are `small`. */
  countReady(input: CountReadyJobsInput): Promise<readonly ReadyCount[]>
  /** Extends the lease by `RUN_LEASE_MS`. */
  renew(input: JobLeaseInput): Promise<boolean>
  /** The job is done, or waits as its replacement. */
  complete(input: JobLeaseInput): Promise<boolean>
  /**
   * The attempt failed: the job waits `delayMs`, or its backoff (one second, doubling, at most a
   * minute), or fails for good at its last attempt. A replacement waits in its place instead.
   */
  retry(input: RetryJobInput): Promise<boolean>
  /** A worker that stopped lets go of the job at no cost: it is ready at once, its attempt unspent. */
  handBack(input: JobLeaseInput): Promise<boolean>
  /** Deletes the project's jobs that finished a day ago. Returns how many. */
  purge(input: { readonly projectId: string }): Promise<number>
}
