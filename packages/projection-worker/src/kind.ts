import type { WorkerKind } from "@sixb/core/internal/workers"
import { ProjectionWorker } from "./worker"

/** A projection writes to PostgreSQL as fast as it takes, so a worker runs one at a time. */
export const projectionWorkerKind: WorkerKind = {
  kind: "projection",
  slots: 1,
  required: (host) => host.definitions.projections.list().length > 0,
  create: (host, { budget }) =>
    new ProjectionWorker(host, { concurrency: projectionWorkerKind.slots, budget }),
  ready: async (host, { waitedMs }) =>
    (await host.storage.projectionRuns?.countReady({ projectId: host.id, waitedMs })) ?? [],
}
