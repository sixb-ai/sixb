import { createHash } from "node:crypto"
import { stableJsonStringify } from "../json"
import type { DatasetIngestSummary } from "../storage/dataset-ingest"
import { type JobPut, putJob } from "../workers/job-kinds"
import type { DatasetDefinition } from "./types"
import { lakeDatasetDefinition } from "./write"

/**
 * The longest a caller waits for the job to be stored. The changes are already stored, so storage
 * that does not answer costs a webhook this much at most, and the attempt goes on behind it.
 */
const PUT_BOUND_MS = 1_000

/** Deliveries waiting this long with no flush progress, and no flush running or failing, stall. */
const STALLED_AFTER_MS = 10 * 60_000

/**
 * Names what a delivery was validated against. A worker that disagrees may run older code than the
 * API that stored it, so what it refuses says nothing about the delivery.
 */
export function datasetDefinitionHash(dataset: DatasetDefinition): string {
  const { schema, primaryKey, sequenceBy } = lakeDatasetDefinition(dataset)
  const definition = stableJsonStringify({ schema, primaryKey, sequenceBy })

  return createHash("sha256").update(definition).digest("hex")
}

/** A dataset's flush request, as the inbox names it. */
export interface DatasetIngestFlushRef {
  readonly datasetId: string
  readonly request: number
}

/**
 * Asks for the flush a request names: the request is the job's key, so whoever asks, its
 * deliveries make one job. One that failed for good, its workers lost each time, is asked for
 * again: the changes still wait, and nothing else would write them.
 */
export async function putIngestFlush(
  jobs: JobPut,
  projectId: string,
  flush: DatasetIngestFlushRef
): Promise<void> {
  await putJob(jobs, {
    projectId,
    kind: "dataset.ingest.flush",
    key: `${flush.datasetId}:${flush.request}`,
    payload: { datasetId: flush.datasetId },
    replace: "failed",
  })
}

/**
 * Asks for a flush from code whose changes are already stored: storage that fails or hangs must
 * not fail or hold it. The request stays open in the inbox, so a later delivery asks again, and so
 * does the orchestrator's `ingest` pass.
 */
export async function tryPutIngestFlush(
  jobs: JobPut,
  projectId: string,
  flush: DatasetIngestFlushRef
): Promise<void> {
  const warn = (reason: unknown) => {
    console.warn(
      `[Sixb] Could not ask for the flush of dataset '${flush.datasetId}'; its changes are stored, and it is asked for again.`,
      reason
    )
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  const answered = putIngestFlush(jobs, projectId, flush).then(
    () => true,
    (error: unknown) => {
      warn(error)
      return true
    }
  )
  const outOfTime = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), PUT_BOUND_MS)
  })

  if (!(await Promise.race([answered, outOfTime]))) {
    warn(`Storage did not answer within ${PUT_BOUND_MS} ms.`)
  }

  clearTimeout(timer)
}

/**
 * Since when a dataset's deliveries have waited with nothing writing them, or null if they haven't
 * for long. The stall starts at the last progress: the oldest delivery's arrival, or the last batch
 * a flush completed after it. It stays the same while nothing moves.
 */
export function ingestStalledSince(summary: DatasetIngestSummary, now: number): number | null {
  const oldest = summary.oldestReceivedAt

  // A flush holds the dataset, or keeps failing on it and reports that itself.
  if (oldest === null || summary.leaseExpiresAt !== null || summary.failureStreak > 0) return null

  const stalledSince = Math.max(oldest.getTime(), summary.lastFlushedAt?.getTime() ?? 0)

  return now - stalledSince < STALLED_AFTER_MS ? null : stalledSince
}
