import {
  PipelineError,
  ProjectionValidationError,
  SyncValidationError,
  WorkflowValidationError,
} from "@sixb/core"
import { reportOrchestratorDispatchFailure } from "@sixb/core/internal/error-reporting"
import { isSixbError } from "@sixb/core/internal/errors"
import type { EventBatchReceipt } from "@sixb/core/internal/events"
import { backoffDelay, waitUnlessAborted } from "@sixb/core/internal/workers"
import { RETRY_BACKOFF } from "./retry-backoff"

/** A dispatch writes one run. Past this it hangs: count it as failed. */
const ATTEMPT_TIMEOUT_MS = 30_000

/** About five minutes of backoff: long enough that a retrying job is worth telling someone about. */
const REPORT_AFTER_ATTEMPTS = 36

/** The most jobs of a target that retry at once. Past it the line waits: its events stay in the log. */
export const MAX_RETRYING_JOBS = 64

/** The most jobs dispatched together. */
const MAX_BATCH_JOBS = 100

/** One run an event asks for. */
export interface DispatchJob {
  readonly event: { readonly id: string; readonly type: string }
  dispatch(): Promise<void>
}

/** What a job that failed failed with, or null for one that was dispatched. */
export type DispatchOutcome = { readonly error: unknown } | null

export interface JobDispatchInput<TJob extends DispatchJob> {
  readonly projectId: string
  /** What the jobs start, such as `pipeline:daily-sales`. */
  readonly target: string
  readonly reporter: object
  readonly signal: AbortSignal
  /**
   * Dispatches jobs at once, and says how each went, in their order. It rejects only when it
   * dispatched none of them: each then goes alone. Without it, jobs go one at a time.
   */
  readonly dispatchMany?: ((jobs: readonly TJob[]) => Promise<readonly DispatchOutcome[]>) | null
}

/**
 * Dispatches what events ask of one target, in the order of the events: one job at a time, or a
 * hundred at once when the target can take them.
 *
 * What happens to a job that fails depends on the failure. One that says something about this event
 * cannot succeed later, so it is reported and dropped at once. Anything else may be an outage, and
 * dropping it would lose the trigger: the job leaves the line and retries beside it for as long as
 * it takes, so it costs the jobs behind it one attempt.
 */
export class JobDispatch<TJob extends DispatchJob = DispatchJob> {
  private readonly retrying = new Set<Promise<boolean>>()
  private retryEnded: () => void = () => {}

  constructor(private readonly input: JobDispatchInput<TJob>) {}

  /**
   * Resolves once each job was dispatched, dropped or left to retry. The batch is finished once none
   * is left to retry, and never when a stop cut it short.
   */
  async all(jobs: readonly TJob[]): Promise<EventBatchReceipt> {
    const { dispatchMany } = this.input
    const step = dispatchMany ? MAX_BATCH_JOBS : 1
    const left: Promise<boolean>[] = []

    for (let from = 0; from < jobs.length; from += step) {
      const batch = jobs.slice(from, from + step)

      if (dispatchMany && batch.length > 1) await this.together(dispatchMany, batch, left)
      else await this.oneByOne(batch, left)
    }

    return { finished: Promise.all(left).then((ended) => ended.every(Boolean)) }
  }

  private async oneByOne(jobs: readonly TJob[], left: Promise<boolean>[]): Promise<void> {
    for (const job of jobs) {
      if (this.input.signal.aborted) {
        left.push(Promise.resolve(false))
        return
      }

      const failure = await attempt(job)
      if (failure) await this.failed(job, failure.error, left)
    }
  }

  /**
   * Each job that fails is handled as if it had gone alone. A batch that fails as a whole may have
   * met a job it cannot take: each job then goes alone, and a job that fails then fails by itself.
   */
  private async together(
    dispatchMany: (jobs: readonly TJob[]) => Promise<readonly DispatchOutcome[]>,
    jobs: readonly TJob[],
    left: Promise<boolean>[]
  ): Promise<void> {
    if (this.input.signal.aborted) {
      left.push(Promise.resolve(false))
      return
    }

    let outcomes: readonly DispatchOutcome[]
    try {
      outcomes = await within(dispatchMany(jobs), "A batch of dispatches")
    } catch (error) {
      console.error(
        `[SixbOrchestrator] Dispatching ${jobs.length} jobs together failed (target=${this.input.target}); dispatching each alone:`,
        error
      )
      return this.oneByOne(jobs, left)
    }

    for (const [index, job] of jobs.entries()) {
      const failure = outcomes[index]
      if (failure) await this.failed(job, failure.error, left)
    }
  }

  /** A job that failed is dropped when no retry can help, and retried beside the line otherwise. */
  private async failed(job: TJob, error: unknown, left: Promise<boolean>[]): Promise<void> {
    if (isPermanentDispatchFailure(error)) {
      this.report(job, error, { attempts: 1, dropped: true })
      return
    }

    if (this.retrying.size >= MAX_RETRYING_JOBS) {
      await new Promise<void>((resolve) => {
        this.retryEnded = resolve
      })
    }

    const retry = this.retry(job, error).finally(() => {
      this.retrying.delete(retry)
      this.retryEnded()
    })
    this.retrying.add(retry)
    left.push(retry)
  }

  /** Whether the job ended, dispatched or dropped, before a stop cut it short. */
  private async retry(job: TJob, firstError: unknown): Promise<boolean> {
    const { signal, target } = this.input
    if (signal.aborted) return false
    let error = firstError

    console.error(
      `[SixbOrchestrator] Dispatch failed (target=${target}, eventId=${job.event.id}); retrying:`,
      error
    )

    for (let attempts = 1; ; attempts++) {
      if (attempts === REPORT_AFTER_ATTEMPTS) {
        this.report(job, error, { attempts, dropped: false })
      }

      await waitUnlessAborted(backoffDelay(attempts - 1, RETRY_BACKOFF), signal)
      if (signal.aborted) return false

      const failure = await attempt(job)
      if (failure === null) return true

      error = failure.error
      if (isPermanentDispatchFailure(error)) {
        this.report(job, error, { attempts: attempts + 1, dropped: true })
        return true
      }
    }
  }

  private report(
    job: TJob,
    error: unknown,
    outcome: { readonly attempts: number; readonly dropped: boolean }
  ): void {
    const { projectId, reporter, target } = this.input
    reportOrchestratorDispatchFailure(reporter, error, {
      projectId,
      eventId: job.event.id,
      eventType: job.event.type,
      target,
      ...outcome,
    })
  }
}

/**
 * Whether retrying this job can ever help. The framework's own errors say so themselves. The
 * validation errors of the dispatchers name a definition or a request that cannot change while
 * this process runs. Anything else is what a database or a driver throws, which carries no
 * classification: a retry is the only choice that loses nothing, and one that never ends is visible
 * in `onError` where a dropped trigger would not be.
 */
function isPermanentDispatchFailure(error: unknown): boolean {
  if (isSixbError(error)) return !error.retryable

  return (
    error instanceof SyncValidationError ||
    error instanceof PipelineError ||
    error instanceof WorkflowValidationError ||
    error instanceof ProjectionValidationError
  )
}

async function attempt(job: DispatchJob): Promise<DispatchOutcome> {
  try {
    await within(job.dispatch(), "Dispatch")
    return null
  } catch (error) {
    return { error }
  }
}

/** `work`, or a rejection once it has been pending past `ATTEMPT_TIMEOUT_MS`. */
async function within<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`[SixbOrchestrator] ${what} hung past ${ATTEMPT_TIMEOUT_MS}ms.`)),
      ATTEMPT_TIMEOUT_MS
    )
  })

  try {
    return await Promise.race([work, timedOut])
  } finally {
    clearTimeout(timer)
  }
}
