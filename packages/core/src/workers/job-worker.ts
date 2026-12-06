import type { ClaimedJob, JobLeaseInput, JobStorage } from "../storage/jobs"
import { JOB_MAX_ATTEMPTS } from "../storage/jobs"
import { claimLoop, normalizeSlots } from "./claim-loop"
import { keepLease } from "./run-claim-worker"
import { Worker } from "./worker"

/**
 * Runs one job, under a signal that aborts when the worker stops or loses the job. It throws to
 * fail the attempt. To run again later, it puts its own job with `replace` and returns: the job
 * waits as that once it is complete.
 */
export type JobHandler = (job: ClaimedJob, signal: AbortSignal) => Promise<void>

export interface JobWorkerConfig {
  readonly projectId: string
  readonly jobs: Pick<JobStorage, "claimNext" | "renew" | "complete" | "retry" | "handBack">
  /** A handler for each kind the worker claims. */
  readonly kinds: Readonly<Record<string, JobHandler>>
  /** Jobs it runs at once. Defaults to 1. */
  readonly slots?: number
}

/**
 * The claim loop for jobs: it claims the oldest ready job of its kinds, runs the kind's handler
 * under a lease it renews, and completes the job, or retries it when the handler throws. A worker
 * that stops hands its jobs back at no cost; one that crashes leaves them to the next claim once
 * their leases end. Recovery is described in this folder's README.
 */
export class JobWorker extends Worker {
  private readonly projectId: string
  private readonly jobs: JobWorkerConfig["jobs"]
  private readonly handlers: ReadonlyMap<string, JobHandler>
  private readonly slots: number

  constructor(config: JobWorkerConfig) {
    super()
    this.projectId = config.projectId
    this.jobs = config.jobs
    this.handlers = new Map(Object.entries(config.kinds))
    this.slots = normalizeSlots(config.slots)
    if (this.handlers.size === 0) {
      throw new Error("[SixbWorker] A job worker needs a handler for at least one kind.")
    }
  }

  /** Jobs this worker runs at once. */
  get concurrency(): number {
    return this.slots
  }

  /**
   * Stops claiming and waits for the jobs in flight to finish. When `timeoutMs` elapses first, it
   * stops them, which hands them back, and returns `false`.
   */
  async drain(timeoutMs?: number): Promise<boolean> {
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0)) {
      throw new Error("[SixbWorker] Drain timeout must be a non-negative finite number.")
    }
    return this.drainRunning(timeoutMs)
  }

  protected run(signal: AbortSignal): Promise<void> {
    const kinds = [...this.handlers.keys()]

    return claimLoop({
      slots: this.slots,
      claiming: AbortSignal.any([signal, this.drainSignal]),
      what: "a job",
      claim: () => this.jobs.claimNext({ projectId: this.projectId, kinds }),
      hold: (job, claimedAt) => this.hold(job, claimedAt, signal),
    })
  }

  private async hold(job: ClaimedJob, claimedAt: number, signal: AbortSignal): Promise<void> {
    const handler = this.handlers.get(job.kind)
    if (!handler) throw new Error(`[SixbWorker] No handler for claimed job kind '${job.kind}'.`)

    const name = `job '${job.kind}' '${job.key}'`
    const held = {
      projectId: job.projectId,
      kind: job.kind,
      key: job.key,
      executionToken: job.execution.token,
    }
    const lease = keepLease({ name, claimedAt, signal, renew: () => this.jobs.renew(held) })

    try {
      try {
        await handler(job, lease.signal)
      } catch (error) {
        // Another claim may hold the job by now.
        if (!lease.lost) await this.release(job, name, held, error, signal.aborted)
        return
      }

      await this.jobs.complete(held).catch((error: unknown) => {
        // Its lease runs out instead, and the job runs again.
        console.error(`[SixbWorker] Could not complete ${name}.`, error)
      })
    } finally {
      lease.stop()
    }
  }

  /** A stopped worker hands the job back at no cost; a failed attempt is retried. */
  private async release(
    job: ClaimedJob,
    name: string,
    held: JobLeaseInput,
    error: unknown,
    stopped: boolean
  ): Promise<void> {
    try {
      if (stopped) {
        await this.jobs.handBack(held)
        return
      }

      if (await this.jobs.retry({ ...held, error: errorMessage(error) })) {
        const outcome =
          job.attempt >= JOB_MAX_ATTEMPTS
            ? `it failed for good after ${JOB_MAX_ATTEMPTS} attempts`
            : "it will be tried again"
        console.error(`[SixbWorker] The ${name} did not finish; ${outcome}.`, error)
      }
    } catch (releaseError) {
      // Its lease runs out instead.
      console.error(`[SixbWorker] Could not let go of ${name}.`, releaseError, error)
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
