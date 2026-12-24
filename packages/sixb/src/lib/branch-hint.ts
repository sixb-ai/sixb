import { currentGitBranch, selectInstance } from "@sixb/cli"
import type { BranchesApi } from "./branch-api"

// Plain `sixb dev` runs on the project's local dev providers, and never switches on its own. When
// the git branch it runs on is also a branch next to production, it says once that
// `sixb dev --branch` would run the code on a copy of production's data. Best effort: signed in
// with `sixb login` only, never past a second and a half, and silent whatever goes wrong.

/** How long `sixb dev` waits for production's answer before it lets the hint go. */
export const BRANCH_HINT_TIMEOUT_MS = 1_500

export const BRANCH_HINT =
  "This git branch is next to production too: sixb dev --branch runs your code on a copy of its data, yours alone."

export interface BranchHintInput {
  /** The project's checkout. */
  readonly root: string
  /** Where the CLI's profile is read from: the process's own by default. */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** Production's branches; signed in as the CLI's profile by default. */
  readonly api?: (signal: AbortSignal) => Promise<BranchesApi>
}

/**
 * The hint, when the current git branch is a branch next to production; null otherwise, and null when
 * not signed in, offline, or past {@link BRANCH_HINT_TIMEOUT_MS}.
 */
export async function branchHint(input: BranchHintInput): Promise<string | null> {
  const env = input.env ?? process.env
  const signedIn = await signedInWithProfile(env).catch(() => false)
  if (!signedIn) return null

  const gaveUp = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      gaveUp.abort()
      resolve(null)
    }, BRANCH_HINT_TIMEOUT_MS)
  })

  try {
    return await Promise.race([hostedHere(input, gaveUp.signal).catch(() => null), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/** The hint, when production lists the current git branch. */
async function hostedHere(input: BranchHintInput, signal: AbortSignal): Promise<string | null> {
  const name = await currentGitBranch(input.root)
  const api = await (input.api ?? signedInBranches)(signal)
  const listing = await api.list(signal)

  // One being deleted takes no new copy.
  const hosted = listing.branches.some(
    (branch) => branch.name === name && branch.wanted !== "deleted"
  )
  return hosted ? BRANCH_HINT : null
}

/** Production's branches as the CLI's profile: loaded only once signed in. */
async function signedInBranches(): Promise<BranchesApi> {
  const { productionBranches } = await import("./branch-api")
  return productionBranches()
}

/**
 * Whether the CLI uses a profile `sixb login` signed in: the address it would ask is then
 * production's. An address in the environment is as often the project's own: no hint for it.
 */
async function signedInWithProfile(
  env: Readonly<Record<string, string | undefined>>
): Promise<boolean> {
  const selected = await selectInstance({ env })
  const profile = selected?.profile?.stored
  return Boolean(profile?.session || profile?.token)
}
