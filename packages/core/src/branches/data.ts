import { createHash } from "node:crypto"
import type { BlobStorage } from "../blob-storage"
import type { LakeStorage } from "../lake-storage/types"
import type { Branches, BranchLogin } from "../provider-branches"
import type { Storage } from "../storage/types"

/**
 * Production's side of a copy. Each of production's providers branches what it holds, in its own
 * storage (`Branches`), under the copy's name: the framework only says which, and in what order.
 * Nothing here copies data or runs branch code.
 */

/** Production's providers, each of which holds a part of every copy. */
export interface BranchDataHost {
  readonly storage: Storage
  readonly lakeStorage: LakeStorage
  readonly blobStorage: BlobStorage
}

/**
 * Production's providers in the order a copy is made: objects first, then the lake, so no
 * object is ahead of the lake (the copy's projections catch up on what the lake holds more),
 * then uploaded files. Throws, naming the first that cannot be branched.
 */
function branchedProviders(host: BranchDataHost): readonly Branches<unknown>[] {
  const unmet = unbranchedProvider(host)
  if (unmet) throw new Error(`[Sixb] Branches need ${unmet.message}.`)

  return [
    host.storage.branches as Branches<unknown>,
    host.lakeStorage.branches as Branches<unknown>,
    host.blobStorage.branches as Branches<unknown>,
  ]
}

/**
 * Makes the copy `name`: production's data as it is now, in each provider's own storage. A provider
 * refuses a name it holds already: `dropBranchData` first, for a new copy, and after a step that
 * fails, for what the steps before it made.
 *
 * Returns the copy's own database login, which the storage makes and the lake's catalog then takes;
 * null when the project's providers keep no database.
 *
 * `fence` throws once another attempt makes the copy. It runs before each step: a caller paused for
 * long stops there, and leaves what it made to that other attempt, which drops it first.
 */
export async function createBranchData(
  host: BranchDataHost,
  name: string,
  fence: () => Promise<void> = async () => {}
): Promise<BranchLogin | null> {
  let login: BranchLogin | undefined

  for (const provider of branchedProviders(host)) {
    await fence()
    login = (await provider.create(name, login)) ?? login
  }
  return login ?? null
}

/**
 * Drops the copy `name` from every provider, what its runtime wrote included: files first, then the
 * lake, then objects, the reverse of how it was made. A provider that holds none of it does
 * nothing. Every provider is asked even when one fails; the first failure is thrown after. `fence`
 * is `createBranchData`'s, and runs before each.
 */
export async function dropBranchData(
  host: BranchDataHost,
  name: string,
  fence: () => Promise<void> = async () => {}
): Promise<void> {
  const failures: unknown[] = []

  for (const provider of [...branchedProviders(host)].reverse()) {
    await fence()
    await provider.drop(name).catch((error: unknown) => failures.push(error))
  }
  if (failures.length > 0) throw failures[0]
}

/** Which of production's providers cannot be branched, and what to use instead, or null. */
export function unbranchedProvider(
  host: BranchDataHost
): { readonly code: "storage" | "lake-storage" | "blob-storage"; readonly message: string } | null {
  if (!host.storage.branches) {
    return {
      code: "storage",
      message: "production's storage to branch its objects: @sixb/pg, whose login may CREATEROLE",
    }
  }
  if (!host.lakeStorage.branches) {
    return {
      code: "lake-storage",
      message: "production's lake storage to branch its datasets: @sixb/ducklake",
    }
  }
  if (!host.blobStorage.branches) {
    return {
      code: "blob-storage",
      message:
        "production's blob storage to branch its uploaded files: a provider whose branches read production's files in place and write their own in a folder of their own",
    }
  }
  return null
}

const MAX_NAMESPACE_LENGTH = 40

/**
 * The namespace a branch goes by in production: its preview's host name and its sandbox's name.
 * Readable, and kept apart from every other branch's by a hash of the exact name.
 */
export function branchNamespaceName(branch: string): string {
  const hash = createHash("sha256").update(branch).digest("hex").slice(0, 8)
  const slug = branch
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_NAMESPACE_LENGTH - hash.length - 1)
    .replace(/-+$/, "")

  return slug ? `${slug}-${hash}` : hash
}
