import type { SixbHostView } from "../runtime/host"
import { unbranchedProvider } from "./data"

/** Why production cannot branch its data: what the Console says, and what the routes refuse. */
export interface BranchesUnavailable {
  readonly code: "storage" | "lake-storage" | "blob-storage"
  /** What is missing, said as the rest of a sentence that starts with "Branches need…". */
  readonly message: string
}

/**
 * What production lacks to branch its data, or null when it has it: storage that keeps the
 * branches, and providers that branch what they hold.
 */
export function branchesUnavailable(
  host: Pick<SixbHostView, "storage" | "lakeStorage" | "blobStorage">
): BranchesUnavailable | null {
  if (!host.storage.hostedBranches) {
    return {
      code: "storage",
      message:
        "@sixb/pg for production's storage: it keeps the branches, and branches their objects",
    }
  }
  return unbranchedProvider(host)
}
