import type { WorkerKind } from "@sixb/core/internal/workers"
import { WorkflowWorker } from "./worker"

export const workflowWorkerKind: WorkerKind = {
  kind: "workflow",
  slots: 1,
  required: (host) => host.definitions.workflows.list().length > 0,
  create: (host, { budget }) =>
    new WorkflowWorker(host, { concurrency: workflowWorkerKind.slots, budget }),
}
