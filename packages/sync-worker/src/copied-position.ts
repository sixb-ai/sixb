import type { SyncDefinition } from "@sixb/core"
import { newestVersions } from "@sixb/core/internal/datasets"
import { branchRefusals } from "@sixb/core/internal/runtime"
import type { SyncRunRecord } from "@sixb/core/storage"
import type { SyncWorkerContext } from "./types"

/**
 * Refuses, on a branch, to append rows the branch holds already. Its copy of the lake is made right
 * after its copy of the sync runs: when production ran the sync in between, its rows came along and
 * the checkpoint past them did not. The other modes write such rows over themselves.
 *
 * A run records the dataset's version as it ended, whether it wrote one or found nothing new. So the
 * sync wrote nothing since its previous run when no newer version is its own.
 */
export async function assertCopyHoldsPosition(
  runtime: SyncWorkerContext,
  sync: SyncDefinition,
  previousRun: SyncRunRecord | undefined
): Promise<void> {
  if (!runtime.branch || sync.config.mode !== "append") return

  const versions = newestVersions(runtime.lakeStorage, sync.target.dataset.id)
  for await (const { versionId, producer } of versions) {
    if (versionId === previousRun?.output?.versionId) return

    if (producer?.kind === "sync" && producer.id === sync.id) {
      throw branchRefusals.syncPosition(runtime.branch, sync.id)
    }
  }
}
