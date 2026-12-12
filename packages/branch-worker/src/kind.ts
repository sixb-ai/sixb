import { branchesUnavailable } from "@sixb/core/internal/branches"
import type { WorkerKind } from "@sixb/core/internal/workers"
import { BranchWorker } from "./worker"

/**
 * Looks after the project's branches next to production. One worker holds every branch: `ready`
 * asks for one whenever the project has a branch and none runs, and a running one leaves nothing.
 * It stays while any branch does, reading the remote for those nobody holds too, and exits once
 * there has been none for its idle time.
 */
export const branchWorkerKind: WorkerKind = {
  kind: "branches",
  slots: 4,
  required: (host) => branchesUnavailable(host) === null,
  unmetRequirement: (host) => BranchWorker.unmetRequirement(host),
  create: (host, context) =>
    new BranchWorker(host, {
      concurrency: branchWorkerKind.slots,
      appPublicOrigin: context.env.SIXB_APP_PUBLIC_ORIGIN || undefined,
      productionEnv: context.productionEnv,
      ...(context.budget ? { idleExitMs: context.budget.idleExitMs } : {}),
    }),
  ready: async (host) => {
    const branches = (await host.storage.hostedBranches?.list({ projectId: host.id })) ?? []
    if (branches.length === 0) return []
    const oldest = Math.min(...branches.map((branch) => branch.createdAt.getTime()))
    return [{ size: "small", count: 1, waited: 0, retries: 0, oldest: new Date(oldest) }]
  },
}
