import type { SixbDefinitions, Storage } from "@sixb/core"
import { getVectorIndexingRuntime, VectorIndexingDeferred } from "@sixb/core/internal/runtime"
import {
  type Job,
  type JobWorkerConfig,
  jobHandlers,
  putJobAgain,
} from "@sixb/core/internal/workers"

/** Before indexing again after storage failed. */
const RETRY_MS = 5_000

export interface VectorIndexingJobHost {
  readonly id: string
  readonly storage: Storage
  readonly definitions: Pick<SixbDefinitions, "ontology">
}

/**
 * The `vector.index` jobs, which embed objects for search by meaning: none for a project with no
 * vector profile. The orchestrator runs them, so model latency and budgets never take a
 * projection's slot. A job waits as long as the work says, for the project's AI limit, and never
 * fails: indexing intent stays in storage until it is written.
 */
export function vectorIndexingJobHandlers(host: VectorIndexingJobHost): JobWorkerConfig["kinds"] {
  const profiles = host.definitions.ontology
    .listObjectTypes()
    .some((type) => Object.keys(type.search?.vectors ?? {}).length > 0)
  if (!profiles) return {}

  if (!host.storage.ontology.vectorIndexing) {
    throw new Error(
      "[SixbProjectionWorker] Vector profiles require durable vector indexing storage."
    )
  }

  const runtime = getVectorIndexingRuntime(host)
  const index = async (job: Job<"vector.index">, signal: AbortSignal) => {
    const { indexingId } = job.payload

    try {
      await runtime.process(indexingId, job.attempt, signal)
    } catch (error) {
      if (signal.aborted) throw error

      const deferred = error instanceof VectorIndexingDeferred
      if (!deferred) {
        console.warn(
          `[SixbProjectionWorker] Could not finish vector indexing '${indexingId}'; retrying storage work.`,
          error
        )
      }

      const delayMs = deferred ? Date.parse(error.availableAt) - Date.now() : RETRY_MS
      await putJobAgain(host.storage.jobs, job, { delayMs })
    }
  }

  return jobHandlers({ "vector.index": { run: index } })
}
