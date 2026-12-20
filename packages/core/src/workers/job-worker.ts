import type { ClaimedJob, JobLeaseInput, JobStorage } from "../storage/jobs"
import { JOB_MAX_ATTEMPTS } from "../storage/jobs"
import type { WorkTopic, WorkWakeups, WorkWatch } from "../storage/work-wakeups"
import { ClaimWorker, withinLease } from "./claim-worker"
import { keepLease, type RunLease } from "./run-claim-worker"

/** How a worker runs one kind of job. */
export interface JobHandler<TJob = ClaimedJob> {
  /**
   * Runs one job, under a signal that aborts when the worker stops or loses the job. It throws to
   * fail the attempt, a {@link RetryLater} to choose how long the next one waits. To run again
   * later without spending an attempt, it puts its own job with `replace` and returns: the job
   * waits as that once it is complete.
   */
  run(job: TJob, signal: AbortSignal): Promise<void>
  /**
   * For a kind that keeps a status of its own: keeps why a job was given up, once it used its
   * attempts without a worker finishing it. The worker then fails the job.
   */
  giveUp?(job: TJob, reason: string, signal: AbortSignal): Promise<void>
}

/**
 * Thrown by a handler that failed the attempt and knows when to try again: the job waits
 * `delayMs` instead of its backoff. The handler has said why already, so the worker logs nothing.
 */
export class RetryLater extends Error {
  constructor(
    readonly delayMs: number,
    options?: { readonly cause?: unknown }
  ) {
    super(`[SixbWorker] Retry in ${delayMs} ms.`, options)
    this.name = "RetryLater"
  }
}

export interface JobWorkerConfig {
  readonly projectId: string
  readonly jobs: Pick<JobStorage, "claimNext" | "renew" | "complete" | "retry" | "handBack">
  /** Tells the worker when a job of its kinds may be ready. Without it, it looks every second. */
  readonly wakeups?: WorkWakeups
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
export class JobWorker extends ClaimWorker<ClaimedJob> {
  private readonly projectId: string
  private readonly jobs: JobWorkerConfig["jobs"]
  private readonly wakeups: WorkWakeups | undefined
  private readonly handlers: ReadonlyMap<string, JobHandler>
  private readonly kinds: readonly string[]

  constructor(config: JobWorkerConfig) {
    super(config.slots)
    this.projectId = config.projectId
    this.jobs = config.jobs
    this.wakeups = config.wakeups
    this.handlers = new Map(Object.entries(config.kinds))
    this.kinds = [...this.handlers.keys()]
    if (this.handlers.size === 0) {
      throw new Error("[SixbWorker] A job worker needs a handler for at least one kind.")
    }
  }

  protected override watch(onReady: () => void): WorkWatch | undefined {
    const topics = this.kinds.map((kind): WorkTopic => `job:${kind}`)
    return this.wakeups?.watch({ projectId: this.projectId, topics, onReady })
  }

  protected claim(): Promise<ClaimedJob | null> {
    return this.jobs.claimNext({ projectId: this.projectId, kinds: this.kinds })
  }

  protected async hold(job: ClaimedJob, claimedAt: number, signal: AbortSignal): Promise<void> {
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
      if (job.givenUp !== undefined) {
        await this.giveUp(job, handler, name, held, job.givenUp, lease, signal)
        return
      }

      try {
        await handler.run(job, lease.signal)
      } catch (error) {
        // No renewal goes out once the job is released. One already sent finds no claim to renew.
        lease.stop()
        // Another claim may hold the job by now.
        if (!lease.lost) await this.release(job, name, held, error, signal.aborted)
        return
      }

      await withinLease(this.jobs.complete(held), name).catch((error: unknown) => {
        // Its lease runs out instead, and the job runs again.
        console.error(`[SixbWorker] Could not complete ${name}.`, error)
      })
    } finally {
      lease.stop()
    }
  }

  /** A job its workers kept losing: its kind keeps why, and it fails for good. */
  private async giveUp(
    job: ClaimedJob,
    handler: JobHandler,
    name: string,
    held: JobLeaseInput,
    reason: string,
    lease: RunLease,
    stopped: AbortSignal
  ): Promise<void> {
    await handler.giveUp?.(job, reason, lease.signal).catch((error: unknown) => {
      console.error(`[SixbWorker] Could not keep why ${name} was given up.`, error)
    })
    // Another claim holds the job by now, and gives it up itself.
    if (lease.lost) return

    // A stop may have cut its kind short: the next claim gives the job up again, at no cost.
    if (stopped.aborted) {
      await withinLease(this.jobs.handBack(held), name).catch((error: unknown) => {
        console.error(`[SixbWorker] Could not hand back ${name}.`, error)
      })
      return
    }

    // A retry past the job's last attempt fails it for good.
    await withinLease(this.jobs.retry({ ...held, error: reason }), name).catch((error: unknown) => {
      // Its lease runs out instead, and the next claim gives it up again.
      console.error(`[SixbWorker] Could not fail ${name}.`, error)
    })
    console.error(`[SixbWorker] The ${name} was given up: ${reason}`)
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
        await withinLease(this.jobs.handBack(held), name)
        return
      }

      if (error instanceof RetryLater) {
        const cause = error.cause ?? error
        await withinLease(
          this.jobs.retry({ ...held, error: errorMessage(cause), delayMs: error.delayMs }),
          name
        )
        return
      }

      if (await withinLease(this.jobs.retry({ ...held, error: errorMessage(error) }), name)) {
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
