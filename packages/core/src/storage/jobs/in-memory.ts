import { type ReadyCount, readySince, tallyReady } from "../run-claim"
import {
  claimedJob,
  holdsJob,
  isClaimableJob,
  isPurgeableJob,
  type JobRelease,
  jobLeaseFrom,
  planJobClaim,
  planJobPut,
  planJobRelease,
} from "./plan"
import type {
  ClaimedJob,
  ClaimNextJobInput,
  CountReadyJobsInput,
  JobLeaseInput,
  JobRecord,
  JobRef,
  JobStorage,
  PutJobInput,
  RetryJobInput,
} from "./types"

export interface InMemoryJobStorageOptions {
  /** The store's clock. Defaults to this process's. */
  readonly now?: () => Date
}

export class InMemoryJobStorage implements JobStorage {
  private rows = new Map<string, JobRecord>()
  private readonly now: () => Date

  constructor(options: InMemoryJobStorageOptions = {}) {
    this.now = options.now ?? (() => new Date())
  }

  async put(input: PutJobInput): Promise<void> {
    const next = planJobPut(this.read(input), input, this.now())
    if (next) this.write(next)
  }

  async get(input: JobRef): Promise<JobRecord | null> {
    return structuredClone(this.read(input))
  }

  async claimNext(input: ClaimNextJobInput): Promise<ClaimedJob | null> {
    const now = this.now()
    const candidates = [...this.rows.values()]
      .filter(
        (job) =>
          job.projectId === input.projectId &&
          input.kinds.includes(job.kind) &&
          !(input.firstTryOnly && job.attempt > 0) &&
          isClaimableJob(job, now)
      )
      .sort(
        (left, right) =>
          left.availableAt.getTime() - right.availableAt.getTime() ||
          left.kind.localeCompare(right.kind) ||
          left.key.localeCompare(right.key)
      )

    for (const job of candidates) {
      const plan = planJobClaim(job, now)
      this.write(plan.job)
      if (plan.take) return claimedJob(structuredClone(plan.job))
    }
    return null
  }

  async countReady(input: CountReadyJobsInput): Promise<readonly ReadyCount[]> {
    const now = this.now()
    const ready = [...this.rows.values()].filter(
      (job) =>
        job.projectId === input.projectId &&
        input.kinds.includes(job.kind) &&
        isClaimableJob(job, now)
    )
    return tallyReady(
      ready.map((job) => ({
        group: `${job.kind}:${job.key}`,
        readySince: readySince(job),
        retry: job.attempt > 0,
      })),
      input,
      now
    )
  }

  async renew(input: JobLeaseInput): Promise<boolean> {
    const job = this.held(input)
    const now = this.now()
    // A live lease only, as the other stores renew.
    if (!job?.execution || job.execution.leaseExpiresAt.getTime() <= now.getTime()) return false

    this.write({
      ...job,
      execution: { ...job.execution, leaseExpiresAt: jobLeaseFrom(now) },
    })
    return true
  }

  complete(input: JobLeaseInput): Promise<boolean> {
    return this.release(input, { type: "complete" })
  }

  retry(input: RetryJobInput): Promise<boolean> {
    return this.release(input, { type: "retry", error: input.error, delayMs: input.delayMs })
  }

  handBack(input: JobLeaseInput): Promise<boolean> {
    return this.release(input, { type: "handBack" })
  }

  async purge(input: { readonly projectId: string }): Promise<number> {
    const now = this.now()
    let purged = 0
    for (const [id, job] of this.rows) {
      if (job.projectId === input.projectId && isPurgeableJob(job, now)) {
        this.rows.delete(id)
        purged += 1
      }
    }
    return purged
  }

  snapshot(): ReadonlyMap<string, JobRecord> {
    return structuredClone(this.rows)
  }

  restore(snapshot: ReadonlyMap<string, JobRecord>): void {
    this.rows = structuredClone(new Map(snapshot))
  }

  private async release(input: JobLeaseInput, release: JobRelease): Promise<boolean> {
    const job = this.held(input)
    if (!job) return false

    this.write(planJobRelease(job, release, this.now()))
    return true
  }

  private held(input: JobLeaseInput): JobRecord | null {
    const job = this.read(input)
    return job && holdsJob(job, input.executionToken) ? job : null
  }

  private read(ref: JobRef): JobRecord | null {
    return this.rows.get(rowId(ref)) ?? null
  }

  private write(job: JobRecord): void {
    this.rows.set(rowId(job), structuredClone(job))
  }
}

function rowId(ref: JobRef): string {
  return `${ref.projectId}\u0000${ref.kind}\u0000${ref.key}`
}
