import type { BlobStorage } from "../blob-storage/types"
import type { LakeStorage } from "../lake-storage/types"
import type { Branches, BranchLogin } from "../provider-branches"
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
 * The project's storage, lake storage and blob storage opened on the branch's copy, each by the
 * provider itself (`branches.open`): what a host on the branch runs on. A provider that cannot be
 * branched, or does not hold the copy, is refused, naming it: a branch never runs on production's own
 * storage, lake or files.
 *
 * `login` is the copy's own, which the database it is kept in lets in there and nowhere else: the
 * project's configuration says where that database is, and needs no credentials for it.
 */
export async function openOnBranch(
  branch: SixbBranch,
  providers: BranchedProviders,
  login: BranchLogin | null
): Promise<BranchedProviders> {
  const open = <T extends object>(what: string, provider: Branched<T>) =>
    openProvider({ branch, login, what, provider })

  return {
    storage: await open("storage", providers.storage),
    lakeStorage: await open("lake storage", providers.lakeStorage),
    blobStorage: await open("blob storage", providers.blobStorage),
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

type Branched<T> = T & { readonly branches?: Branches<T> }

async function openProvider<T extends object>(input: {
  readonly branch: SixbBranch
  readonly login: BranchLogin | null
  readonly what: string
  readonly provider: Branched<T>
}): Promise<T> {
  const { branch, login, what, provider } = input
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
    return await branches.open(branch.copy, login ?? undefined)
  } catch (error) {
    throw new RuntimeError(
      `[Sixb] Branch "${branch.name}" could not be opened on the project's ${what}${named}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
      { cause: error }
    )
  }
}

function providerName(provider: object): string {
  const name = provider.constructor?.name
  return name && name !== "Object" ? ` (${name})` : ""
}
