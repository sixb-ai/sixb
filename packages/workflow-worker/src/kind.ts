import type { WorkerKind } from "@sixb/core/internal/workers"
import { workflowClaimScope } from "./claim-scope"
import { WorkflowWorker } from "./worker"

export const workflowWorkerKind: WorkerKind = {
  kind: "workflow",
  slots: 1,
  required: (host) => host.definitions.workflows.list().length > 0,
  create: (host, { budget }) =>
    new WorkflowWorker(host, { concurrency: workflowWorkerKind.slots, budget }),
  // Of the workflows its worker defines, under their limits: a due waiting run counts as a queued one.
  ready: async (host, { waitedMs }) => {
    const { definitionHashes, concurrencyLimits } = workflowClaimScope(
      host.definitions.workflows.list()
    )
    return (
      (await host.storage.workflowRuns?.countReady({
        projectId: host.id,
        waitedMs,
        definitionHashes,
        concurrencyLimits,
      })) ?? []
    )
  },
}
