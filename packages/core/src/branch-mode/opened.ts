import type { BlobStorage } from "../blob-storage/types"
import type { LakeStorage } from "../lake-storage/types"
import type { Branches } from "../provider-branches"
import { RuntimeError } from "../runtime/errors"
import type { Storage } from "../storage/types"
import type { SixbBranch } from "./mode"

/** The three providers that hold a project's data, which a branch opens on itself. */
export interface BranchedProviders {
  readonly storage: Storage
  readonly lakeStorage: LakeStorage
  readonly blobStorage: BlobStorage
}

/**
 * The project's storage, lake storage and blob storage opened on `branch`, each by the provider
 * itself (`branches.open`): what a host on the branch runs on. A provider that cannot be branched,
 * or does not hold the branch, is refused, naming it: a branch never runs on production's own
 * storage, lake or files.
 */
export async function openOnBranch(
  branch: SixbBranch,
  providers: BranchedProviders
): Promise<BranchedProviders> {
  return {
    storage: await openProvider(branch, "storage", providers.storage),
    lakeStorage: await openProvider(branch, "lake storage", providers.lakeStorage),
    blobStorage: await openProvider(branch, "blob storage", providers.blobStorage),
  }
}

/**
 * Which of the providers can still be branched: production's own, never opened on a branch. The
 * provider `branches.open` returns has no `branches` (`Branches.open`), so this tells them apart.
 */
export function unopenedProviders(providers: BranchedProviders): readonly string[] {
  return (
    [
      ["storage", providers.storage],
      ["lake storage", providers.lakeStorage],
      ["blob storage", providers.blobStorage],
    ] as const
  )
    .filter(([, provider]) => provider.branches !== undefined)
    .map(([what]) => what)
}

async function openProvider<T extends object>(
  branch: SixbBranch,
  what: string,
  provider: T & { readonly branches?: Branches<T> }
): Promise<T> {
  const named = providerName(provider)
  const branches = provider.branches
  if (!branches) {
    throw new RuntimeError(
      `[Sixb] Branch "${branch.name}" cannot run: the project's ${what}${named} cannot be ` +
        `branched, and a branch never runs on production's own ${what}. Use a ${what} provider ` +
        "that implements branches."
    )
  }

  try {
    return await branches.open(branch.name)
  } catch (error) {
    // Told apart only now: a provider that holds the branch says why it could not open it.
    const held = await branches.list().then(
      (names) => names.includes(branch.name),
      () => true
    )
    if (held) {
      throw new RuntimeError(
        `[Sixb] Branch "${branch.name}" could not be opened on the project's ${what}${named}: ` +
          `${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      )
    }

    throw new RuntimeError(
      `[Sixb] Branch "${branch.name}" does not exist in the project's ${what}${named}. ` +
        "Production branches its data when the branch is opened: from the Console, " +
        "`sixb preview` or `sixb dev --branch`.",
      { cause: error }
    )
  }
}

function providerName(provider: object): string {
  const name = provider.constructor?.name
  return name && name !== "Object" ? ` (${name})` : ""
}
