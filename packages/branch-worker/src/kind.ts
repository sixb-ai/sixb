import type { WorkerKind } from "@sixb/core/internal/workers"
import { BranchWorker } from "./worker"

/** Looks after the project's branches next to production. Production names it to run it. */
export const branchWorkerKind: WorkerKind = {
  kind: "branches",
  slots: 4,
  required: () => false,
  unmetRequirement: (host) => BranchWorker.unmetRequirement(host),
  create: (host, context) =>
    new BranchWorker(host, {
      concurrency: branchWorkerKind.slots,
      appPublicOrigin: context.env.SIXB_APP_PUBLIC_ORIGIN || undefined,
      productionEnv: context.productionEnv,
    }),
}
