import { readMachine } from "@sixb/core/internal/machine"
import type { LoadedSixbHost } from "./loadSixb"
import type { WorkerConcurrency, WorkerType } from "./worker-registry"

/** What the runs of a process share. An unnamed limit is a provider that runs one at a time. */
export interface WorkerResources {
  readonly cpus: number
  readonly lakeOperations?: number
  readonly storageOperations?: number
}

/**
 * What a pool's writes never take (`PgAdmission`). The slots are as many as the writes it runs at
 * once, so no run waits for a place behind others of its type.
 */
const STORAGE_HEADROOM = 2

/**
 * The slots each worker type gets from what the process has. "Concurrency" in
 * `packages/sixb/docs/execution-model.md` gives each rule and why.
 */
export function workerSlots(
  resources: WorkerResources
): Readonly<Record<"pipeline" | "sync" | "workflow" | "projection", number>> {
  const lake = resources.lakeOperations ?? 1
  const storage = Math.max(1, (resources.storageOperations ?? 1) - STORAGE_HEADROOM)

  return {
    pipeline: lake,
    sync: lake,
    workflow: storage,
    projection: Math.max(1, Math.min(2 * resources.cpus, Math.floor(storage / 2))),
  }
}

/** The slots of this process's workers: what a flag or the environment set, else `workerSlots`. */
export function withWorkerSlots(
  configured: WorkerConcurrency,
  host: {
    readonly lakeStorage: Pick<LoadedSixbHost["lakeStorage"], "maxConcurrentOperations">
    readonly storage: Pick<LoadedSixbHost["storage"], "maxConcurrentOperations">
  }
): WorkerConcurrency {
  const slots: Partial<Record<WorkerType, number>> = workerSlots({
    cpus: readMachine().cpus,
    lakeOperations: host.lakeStorage.maxConcurrentOperations,
    storageOperations: host.storage.maxConcurrentOperations,
  })

  return { ...slots, ...configured }
}
