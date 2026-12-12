import type { WorkerKind } from "@sixb/core/internal/workers"
import { PipelineWorker } from "./worker"

/** A SQL step uses every core its worker has, so a worker runs one pipeline at a time. */
export const pipelineWorkerKind: WorkerKind = {
  kind: "pipeline",
  slots: 1,
  required: (host) => host.definitions.pipelines.list().length > 0,
  create: (host, { budget }) =>
    new PipelineWorker(host, { concurrency: pipelineWorkerKind.slots, budget }),
  ready: async (host, { waitedMs }) =>
    (await host.storage.pipelineRuns?.countReady({ projectId: host.id, waitedMs })) ?? [],
}
