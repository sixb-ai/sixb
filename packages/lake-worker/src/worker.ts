import { reportLakeRetentionFailure } from "@sixb/core/internal/error-reporting"
import { captureSixbFailure } from "@sixb/core/internal/errors"
import {
  DatasetIngestFlushError,
  type DatasetIngestRuntime,
  getDatasetIngestRuntime,
  getLakeRetentionRuntime,
  type LakeRetention,
} from "@sixb/core/internal/runtime"
import {
  type BackoffPolicy,
  backoffDelay,
  type Job,
  type JobHandlers,
  JobWorker,
  jobHandlers,
  putJobAgain,
  type WorkerBudget,
} from "@sixb/core/internal/workers"
import type { LakeRetentionReport } from "@sixb/core/lake-storage"
import type { JobStorage } from "@sixb/core/storage"

const FAILURE_CODES = ["internal.unexpected", "runtime.cancelled"] as const

/** Four at a time, so the flushes of several datasets run together and beside a long retention run. */
const DEFAULT_CONCURRENCY = 4

/** The jobs a lake worker runs: what its kind counts to start one. */
export const LAKE_JOBS = ["lake.retention", "dataset.ingest.flush"] as const

/**
 * A failed flush is tried again sooner at first, then every minute, for as long as it fails: its
 * changes stay in the inbox until one succeeds. The flush reports a dataset that keeps failing.
 */
const FLUSH_RETRY: BackoffPolicy = { initialMs: 1_000, maxMs: 60_000 }

/**
 * A flush that finds the dataset held tries again this soon, not when the holder's lease would
 * expire: the holder releases it as soon as it is done, often long before.
 */
const BUSY_RETRY_MS = 1_000

export interface LakeWorkerHost {
  readonly id: string
  readonly storage: { readonly jobs: JobStorage }
}

export interface LakeWorkerOptions {
  /** Maximum lake jobs this worker claims and executes at once. Defaults to 4. */
  readonly concurrency?: number
  /** Holds the worker to its size and memory, as one started for a size is. */
  readonly budget?: WorkerBudget
}

/**
 * Runs the lake's jobs, so lake work never takes a slot from the runs that write the lake: a
 * dataset's ingested changes, and the retention of replaced dataset versions and their files.
 */
export class LakeWorker extends JobWorker {
  private readonly host: LakeWorkerHost
  private readonly retention: LakeRetention
  private readonly ingest: DatasetIngestRuntime
  private retentionRunning = false

  constructor(host: LakeWorkerHost, options: LakeWorkerOptions = {}) {
    super({
      projectId: host.id,
      jobs: host.storage.jobs,
      kinds: jobHandlers({
        "lake.retention": { run: (job, signal) => this.runRetention(job, signal) },
        "dataset.ingest.flush": { run: (job, signal) => this.flush(job, signal) },
      } satisfies Required<Pick<JobHandlers, (typeof LAKE_JOBS)[number]>>),
      slots: options.concurrency ?? DEFAULT_CONCURRENCY,
      budget: options.budget,
    })

    this.host = host
    this.retention = getLakeRetentionRuntime(host)
    this.ingest = getDatasetIngestRuntime(host)
  }

  /**
   * Runs one interval's request, unless a run is going: the slots are for flushes, and the next
   * interval's request takes what that run leaves. The next interval's request is also the retry,
   * so a run that fails is reported once and ends.
   */
  private async runRetention(job: Job<"lake.retention">, signal: AbortSignal) {
    if (this.retentionRunning) return

    this.retentionRunning = true
    try {
      const report = await this.retention.runRequested(job.payload.intervalStart, signal)

      if (report && changedAnything(report)) {
        console.info(
          `[SixbLakeWorker] Lake retention expired ${report.expiredVersions} version(s) and deleted ` +
            `${report.deletedFiles + report.orphanedFiles} file(s)` +
            (report.hasMore ? "; the next run continues." : ".")
        )
      }
    } catch (error) {
      if (signal.aborted) throw error
      this.reportRetention(job, error)
    } finally {
      this.retentionRunning = false
    }
  }

  private reportRetention(job: Job<"lake.retention">, error: unknown): void {
    reportLakeRetentionFailure(this.host, error, {
      projectId: this.host.id,
      intervalStart: job.payload.intervalStart,
      failure: captureSixbFailure(error, {
        allowedCodes: FAILURE_CODES,
        defaultCode: "internal.unexpected",
      }),
    })
  }

  /**
   * A flush job never fails: it asks for itself again, and the next attempt resumes the batch
   * where this one stopped.
   */
  private async flush(job: Job<"dataset.ingest.flush">, signal: AbortSignal) {
    const { datasetId } = job.payload
    const jobs = this.host.storage.jobs

    try {
      const outcome = await this.ingest.flush(datasetId, signal)
      if (outcome.kind !== "busy") return

      const soon = Math.min(outcome.until.getTime() - Date.now(), BUSY_RETRY_MS)
      await putJobAgain(jobs, job, { delayMs: soon })
    } catch (error) {
      if (signal.aborted) throw error

      // The inbox counts the failures of a flush that held the dataset; the job counts the rest, as
      // each try is a new job.
      const failures =
        error instanceof DatasetIngestFlushError
          ? error.failureStreak
          : (job.payload.failures ?? 0) + 1
      const delayMs = backoffDelay(Math.max(failures - 1, 0), FLUSH_RETRY)

      console.warn(
        `[SixbLakeWorker] Flushing the ingested changes of dataset '${datasetId}' failed; retrying in ${delayMs / 1_000} s.`,
        error
      )
      await putJobAgain(jobs, job, { payload: { datasetId, failures }, delayMs })
    }
  }
}

function changedAnything(report: LakeRetentionReport): boolean {
  return report.expiredVersions + report.deletedFiles + report.orphanedFiles > 0
}
