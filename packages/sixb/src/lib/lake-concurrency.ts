import type { LakeStorage } from "@sixb/core/lake-storage"
import type { WorkerConcurrency } from "./worker-registry"

/**
 * The concurrency of a process's workers: what a flag or the environment set, else, for the runs
 * that end in the lake, what the lake runs at once, which it sizes from the process's memory and
 * cores. The other types keep their worker's default: a projection or a workflow run commits to
 * storage, where more of them conflict.
 */
export function withLakeConcurrency(
  configured: WorkerConcurrency,
  lakeStorage: Pick<LakeStorage, "maxConcurrentOperations">
): WorkerConcurrency {
  const operations = lakeStorage.maxConcurrentOperations ?? 1

  return {
    pipeline: operations,
    sync: operations,
    ...configured,
  }
}
