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

/** The most jobs of one target that retry at once: the others wait for one of them to end. */
const MAX_RETRYING_PER_TARGET = 64

/** Past this many jobs held back, the line waits: the backlog stays in the event log. */
export const MAX_HELD_JOBS = 5_000

/** The most jobs one batch admits at once: the log hands over about this many events at a time. */
const MAX_BATCH_JOBS = 100

/** One thing an event asks for: one run of one primitive. */
export interface DispatchJob {
  readonly event: { readonly id: string; readonly type: string }
  /** What the job would start, such as `pipeline:daily-sales`. */
  readonly target: string
  dispatch(): Promise<void>
  /**
   * Set when the job may be admitted together with the other jobs of its batch. The jobs that share
   * one go out together, where the first of them stands in line.
   */
  readonly batch?: DispatchBatch
}

/** What a job that failed failed with, or null for one that was dispatched. */
export type DispatchOutcome = { readonly error: unknown } | null

/** Jobs admitted together: runs of one workflow, queued in one transaction. */
export interface DispatchBatch {
  /**
   * Admits `jobs`, jobs of this batch in line order, and says how each went, in that order. It
   * rejects only when it admitted none of them: each is then dispatched alone.
   */
  admit(jobs: readonly DispatchJob[]): Promise<readonly DispatchOutcome[]>
}

export interface JobDispatchInput {
  readonly projectId: string
  readonly reporter: object
  readonly signal: AbortSignal
}

/** The jobs of one target that are held back, which take turns retrying. */
interface HeldTarget {
  retrying: number
  readonly waiting: (() => void)[]
}

/**
 * Dispatches each job on its own, so that one job that fails costs the others one attempt. Jobs go
 * out in order, one at a time, except those of a batch, which go out together, then one at a time
 * if the batch as a whole fails.
 *
 * What happens to a job that fails depends on the failure. One that says something about this event
 * cannot succeed later, so it is reported and dropped at once. Anything else may be an outage, and
 * dropping it would lose the trigger: the job leaves the line and retries beside it for as long as
 * it takes. A target whose jobs all fail holds back its own jobs and nobody else's, until there are
 * thousands of them.
 */
export class JobDispatch {
  private readonly held = new Map<string, HeldTarget>()
  private readonly holds = new Set<Promise<boolean>>()
  private readonly waitingForRoom: (() => void)[] = []

  constructor(private readonly input: JobDispatchInput) {}

  /**
   * Resolves once each job was dispatched, dropped or left to retry. The batch is finished once none
   * is left to retry.
   */
  async all(jobs: readonly DispatchJob[]): Promise<EventBatchReceipt> {
    const retries: Promise<boolean>[] = []

    for (const group of inLine(jobs)) {
      if (this.input.signal.aborted) return { finished: Promise.resolve(false) }

      const [first] = group
      if (group.length > 1 && first?.batch) await this.together(first.batch, group, retries)
      else if (first) await this.one(first, retries)
    }

    return { finished: Promise.all(retries).then((ended) => ended.every(Boolean)) }
  }

  /** Waits for the retries in flight. They end at once when the signal aborts. */
  async drain(): Promise<void> {
    await Promise.all(this.holds)
  }

  private async one(job: DispatchJob, retries: Promise<boolean>[]): Promise<void> {
    const failure = await attempt(job)
    if (failure !== null) await this.failed(job, failure.error, retries)
  }

  /**
   * Admits a batch's jobs at once. Each job that fails is handled as if it had gone alone. A batch
   * that fails as a whole may have met a job it cannot take: each job then goes alone, and a job
   * that fails then fails by itself.
   */
  private async together(
    batch: DispatchBatch,
    jobs: readonly DispatchJob[],
    retries: Promise<boolean>[]
  ): Promise<void> {
    let outcomes: readonly DispatchOutcome[]
    try {
      outcomes = await within(batch.admit(jobs), "A batch of dispatches")
    } catch (error) {
      console.error(
        `[SixbOrchestrator] Dispatching ${jobs.length} jobs together failed (target=${jobs[0]?.target}); dispatching each alone:`,
        error
      )
      for (const job of jobs) {
        if (this.input.signal.aborted) return
        await this.one(job, retries)
      }
      return
    }

    for (const [index, job] of jobs.entries()) {
      const outcome = outcomes[index]
      if (outcome) await this.failed(job, outcome.error, retries)
    }
  }

  /** A job that failed is dropped when no retry can help, and retried beside the line otherwise. */
  private async failed(
    job: DispatchJob,
    error: unknown,
    retries: Promise<boolean>[]
  ): Promise<void> {
    if (isPermanentDispatchFailure(error)) {
      this.report(job, error, { attempts: 1, dropped: true })
      return
    }

    while (this.holds.size >= MAX_HELD_JOBS) {
      await new Promise<void>((resolve) => this.waitingForRoom.push(resolve))
    }

    const hold = this.hold(job, error).finally(() => {
      this.holds.delete(hold)
      this.waitingForRoom.shift()?.()
    })
    this.holds.add(hold)
    retries.push(hold)
  }

  /** Retries a job among those of its target. Says whether it ended before a stop cut it short. */
  private async hold(job: DispatchJob, error: unknown): Promise<boolean> {
    const target = this.held.get(job.target) ?? { retrying: 0, waiting: [] }
    this.held.set(job.target, target)

    try {
      if (target.retrying >= MAX_RETRYING_PER_TARGET) {
        await new Promise<void>((resolve) => target.waiting.push(resolve))
      } else {
        target.retrying++
      }
      return await this.retry(job, error)
    } finally {
      // The next one takes this one's turn as it is.
      const next = target.waiting.shift()
      if (next) next()
      else if (--target.retrying === 0) this.held.delete(job.target)
    }
  }

  private async retry(job: DispatchJob, firstError: unknown): Promise<boolean> {
    const { signal } = this.input
    if (signal.aborted) return false
    let error = firstError

    console.error(
      `[SixbOrchestrator] Dispatch failed (target=${job.target}, eventId=${job.event.id}); retrying:`,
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
    job: DispatchJob,
    error: unknown,
    outcome: { readonly attempts: number; readonly dropped: boolean }
  ): void {
    reportOrchestratorDispatchFailure(this.input.reporter, error, {
      projectId: this.input.projectId,
      eventId: job.event.id,
      eventType: job.event.type,
      target: job.target,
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

/**
 * The jobs in line, one group each, but the jobs of one batch gathered in groups where the first of
 * each stands, at most `MAX_BATCH_JOBS` to a group.
 */
function inLine(jobs: readonly DispatchJob[]): readonly (readonly DispatchJob[])[] {
  const groups: DispatchJob[][] = []
  const open = new Map<DispatchBatch, DispatchJob[]>()

  for (const job of jobs) {
    const group = job.batch && open.get(job.batch)
    if (group && group.length < MAX_BATCH_JOBS) {
      group.push(job)
      continue
    }

    const started = [job]
    groups.push(started)
    if (job.batch) open.set(job.batch, started)
  }

  return groups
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
