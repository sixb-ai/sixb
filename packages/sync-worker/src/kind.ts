import type { WorkerKind } from "@sixb/core/internal/workers"
import { SyncWorker } from "./worker"

/** Syncs mostly wait on their source: eight in one process ran as fast as eight processes. */
export const syncWorkerKind: WorkerKind = {
  kind: "sync",
  slots: 8,
  required: (host) => host.definitions.syncs.list().length > 0,
  create: (host, { budget }) => new SyncWorker(host, { concurrency: syncWorkerKind.slots, budget }),
  ready: async (host, { waitedMs }) =>
    (await host.storage.syncRuns?.countReady({ projectId: host.id, waitedMs })) ?? [],
}
