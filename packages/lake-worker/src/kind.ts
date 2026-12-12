import { getDatasetIngestRuntime, getLakeRetentionRuntime } from "@sixb/core/internal/runtime"
import type { WorkerKind } from "@sixb/core/internal/workers"
import { LAKE_JOBS, LakeWorker } from "./worker"

/** Cleans up the lake and writes what ingestion stored, when the project does either. */
export const lakeWorkerKind: WorkerKind = {
  kind: "lake",
  slots: 4,
  required: (host) =>
    getLakeRetentionRuntime(host).automatic || getDatasetIngestRuntime(host).enabled,
  create: (host, { budget }) => new LakeWorker(host, { concurrency: lakeWorkerKind.slots, budget }),
  ready: (host, { waitedMs }) =>
    host.storage.jobs.countReady({ projectId: host.id, kinds: LAKE_JOBS, waitedMs }),
}
