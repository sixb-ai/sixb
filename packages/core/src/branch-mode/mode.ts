import { createHash } from "node:crypto"
import { assertBranchName, type BranchLogin } from "../provider-branches"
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
  /**
   * This runtime's own copy of production on the branch, such as `"feature/invoices@1f0c9a3e"`:
   * the branch's preview and each person running it have one each.
   */
  readonly copy: string
}

/** The branch's name. Whatever starts the branch sets it, as it sets `NODE_ENV`. */
export const BRANCH_NAME_ENV = "SIXB_BRANCH"

/** The copy of production the runtime runs on, set beside {@link BRANCH_NAME_ENV}. */
export const BRANCH_COPY_ENV = "SIXB_BRANCH_COPY"

/** The database login of that copy, when its providers keep it in one: what `branches.open` takes. */
export const BRANCH_USER_ENV = "SIXB_BRANCH_USER"
export const BRANCH_PASSWORD_ENV = "SIXB_BRANCH_PASSWORD"

/** The variables a process on the copy starts with, over the project's own. */
export function branchModeEnv(input: {
  readonly branch: SixbBranch
  readonly login: BranchLogin | null
}): Record<string, string> {
  const { branch, login } = input
  return {
    [BRANCH_NAME_ENV]: branch.name,
    [BRANCH_COPY_ENV]: branch.copy,
    ...(login ? { [BRANCH_USER_ENV]: login.user, [BRANCH_PASSWORD_ENV]: login.password } : {}),
  }
}

/** Read the branch the host says this process runs as. */
export function resolveBranchMode(
  env: Readonly<Record<string, string | undefined>>
): SixbBranch | null {
  const name = env[BRANCH_NAME_ENV]
  if (name === undefined) return null

  const refuse = (variable: string) => (message: string) =>
    new RuntimeError(`[Sixb] ${variable}: ${message}`)
  assertBranchName(name, refuse(BRANCH_NAME_ENV))

  const copy = env[BRANCH_COPY_ENV]
  if (copy === undefined) {
    throw new RuntimeError(
      `[Sixb] ${BRANCH_NAME_ENV} is set without ${BRANCH_COPY_ENV}, which names the copy of ` +
        "production to run on. Leave both to what starts a branch, such as `sixb dev --branch`."
    )
  }
  assertBranchName(copy, refuse(BRANCH_COPY_ENV))

  return Object.freeze({ name, copy })
}

/**
 * The variables as they were when core was first evaluated. Core is imported before the body of
 * `sixb.config.ts` runs, so nothing the project's code does to `process.env` changes the branch a
 * host runs as. Only the raw values are kept: they are validated when a host is built, so a wrong one
 * fails the host, not every import of core.
 */
const HOST_ENV: Readonly<Record<string, string | undefined>> = Object.freeze({
  [BRANCH_NAME_ENV]: process.env[BRANCH_NAME_ENV],
  [BRANCH_COPY_ENV]: process.env[BRANCH_COPY_ENV],
  [BRANCH_USER_ENV]: process.env[BRANCH_USER_ENV],
  [BRANCH_PASSWORD_ENV]: process.env[BRANCH_PASSWORD_ENV],
})

/** The branch this process runs as, as its environment said when core loaded: null off one. */
export function hostBranch(): SixbBranch | null {
  return resolveBranchMode(HOST_ENV)
}

/** The login of the copy this process runs on, or null when it was given none. */
export function hostBranchLogin(): BranchLogin | null {
  const user = HOST_ENV[BRANCH_USER_ENV]
  const password = HOST_ENV[BRANCH_PASSWORD_ENV]
  return user && password ? { user, password } : null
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
 * The project id a runtime on a branch keys its broker streams by, so that nothing it publishes
 * reaches a subscriber of production, or of another copy, on a shared broker. The branch's other
 * runtimes hold the same objects and artifacts under the same ids: it takes the copy's name to tell
 * them apart, not the branch's.
 *
 * It keeps to `[a-zA-Z0-9_-]`, which every broker accepts. A name may hold `/` or `.`, so the
 * readable part is a slug, and the hash of the exact name keeps `feature/a` and `feature-a` apart.
 */
export function branchTransportId(projectId: string, branch: SixbBranch): string {
  const slug = branch.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
  const hash = createHash("sha256").update(branch.copy).digest("hex").slice(0, 8)

  return `${projectId}--branch-${slug}-${hash}`
}
