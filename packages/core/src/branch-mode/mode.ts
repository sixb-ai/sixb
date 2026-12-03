import { createHash } from "node:crypto"
import { assertBranchName } from "../provider-branches"
import { RuntimeError } from "../runtime/errors"
import { type BranchedProviders, unopenedProviders } from "./opened"

/**
 * The branch a runtime runs as, when it runs as one: the git branch's code on production's data as
 * it was when the branch was copied, in production's own storage. `null` everywhere else,
 * production and plain `sixb dev` included.
 */
export interface SixbBranch {
  /** The git branch's name, such as `"feature/invoices"`. */
  readonly name: string
}

/** The branch's name. Whatever starts the branch sets it, as it sets `NODE_ENV`. */
export const BRANCH_NAME_ENV = "SIXB_BRANCH"

/** Read the branch the host says this process runs as. */
export function resolveBranchMode(
  env: Readonly<Record<string, string | undefined>>
): SixbBranch | null {
  const name = env[BRANCH_NAME_ENV]
  if (name === undefined) return null

  assertBranchName(name, (message) => new RuntimeError(`[Sixb] ${BRANCH_NAME_ENV}: ${message}`))

  return Object.freeze({ name })
}

/**
 * The variable as it was when core was first evaluated. Core is imported before the body of
 * `sixb.config.ts` runs, so nothing the project's code does to `process.env` changes the branch a
 * host runs as. Only the raw value is kept: it is validated when a host is built, so a wrong one
 * fails the host, not every import of core.
 */
const HOST_ENV: Readonly<Record<string, string | undefined>> = Object.freeze({
  [BRANCH_NAME_ENV]: process.env[BRANCH_NAME_ENV],
})

/** The branch this process runs as, as its environment said when core loaded: null off one. */
export function hostBranch(): SixbBranch | null {
  return resolveBranchMode(HOST_ENV)
}

/**
 * The branch a host built on these providers runs as: the one its process runs as, or null. On a
 * branch the providers must be the ones `branches.open` returned, which createSixb() opens: a
 * provider that can still be branched is production's own, and the host refuses it.
 */
export function resolveHostBranch(providers: BranchedProviders): SixbBranch | null {
  const branch = hostBranch()
  if (!branch) return null

  const unopened = unopenedProviders(providers)
  if (unopened.length > 0) {
    throw new RuntimeError(
      `[Sixb] Branch "${branch.name}": this host's ${unopened.join(", ").replace(/, (?=[^,]*$)/, " and ")} ` +
        `${unopened.length === 1 ? "is" : "are"} production's, so it would not run on the ` +
        "branch's data. Build the host with createSixb(), which opens them on the branch."
    )
  }
  return branch
}

/**
 * The project id the branch's broker streams and queue lanes go by, so that nothing it publishes
 * or enqueues reaches a consumer of production, or of another branch, on shared infrastructure.
 *
 * It keeps to `[a-zA-Z0-9_-]`, which every provider accepts. A git branch name may hold `/` or `.`,
 * so the readable part is a slug, and the hash of the exact name keeps `feature/a` and `feature-a`
 * apart. One runtime runs a branch at a time, so the name is all it takes.
 */
export function branchTransportId(projectId: string, branch: SixbBranch): string {
  const slug = branch.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
  const hash = createHash("sha256").update(branch.name).digest("hex").slice(0, 8)

  return `${projectId}--branch-${slug}-${hash}`
}
