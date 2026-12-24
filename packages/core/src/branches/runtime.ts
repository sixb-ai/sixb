/**
 * What a branch's runtime is told by whatever started it, `sixb deploy --preview` or
 * `sixb dev --branch`, besides `SIXB_BRANCH`: plumbing between the two, in the runtime's
 * environment. A runtime on a branch with none of it still runs on the
 * branch; nobody can sign into it.
 */
export interface BranchRuntime {
  /**
   * The key the handover asks for: whoever started the branch prepares sign-ins with it
   * (`branches/handover.ts`). Null when nothing gave one: nobody signs in then.
   */
  readonly key: string | null
  /**
   * Where people open the branch, when whoever started it says so: the only origin it answers
   * browsers on. Null on a developer's computer, which answers at the origins it serves on.
   */
  readonly origin: string | null
  /** Production's app, when the deployment says where: the branch's bar links back to it. */
  readonly productionOrigin: string | null
  /** When production branched the branch's data: its data is production's as of then. */
  readonly takenAt: string | null
}

const runtimes = new WeakMap<object, BranchRuntime>()

/** The branch runtime a host runs on, or null off a branch. */
export function branchRuntimeOf(host: object): BranchRuntime | null {
  return runtimes.get(host) ?? null
}

/** Records what started the branch `host` runs as: createSixb() does, from its environment. */
export function attachBranchRuntime(host: object, runtime: BranchRuntime): void {
  runtimes.set(host, Object.freeze({ ...runtime }))
}

/** What the environment says of the branch's runtime: {@link BranchRuntime}. */
export function branchRuntimeFromEnv(
  env: Readonly<Record<string, string | undefined>>
): BranchRuntime {
  const key = env[BRANCH_KEY_ENV] || null
  if (key !== null && key.length < 32) {
    throw new Error(
      `[Sixb] ${BRANCH_KEY_ENV} must be at least 32 characters: whoever started the branch signs people in with it.`
    )
  }

  return {
    key,
    origin: env[BRANCH_PUBLIC_ORIGIN_ENV] || null,
    productionOrigin: env[BRANCH_PRODUCTION_ORIGIN_ENV] || null,
    takenAt: env[BRANCH_COPIED_AT_ENV] || null,
  }
}

/**
 * The key the handover asks for: production's for a branch's preview, and `sixb dev --branch` draws
 * one for each run.
 */
export const BRANCH_KEY_ENV = "SIXB_BRANCH_KEY"

/** Where people open the branch: its app sends its API requests there. */
export const BRANCH_PUBLIC_ORIGIN_ENV = "SIXB_BRANCH_PUBLIC_ORIGIN"

/** Production's app, when the deployment says where: the branch's banner links back to it. */
export const BRANCH_PRODUCTION_ORIGIN_ENV = "SIXB_BRANCH_PRODUCTION_ORIGIN"

/** When production copied the branch, as an ISO time: what the branch's bar says of its data. */
export const BRANCH_COPIED_AT_ENV = "SIXB_BRANCH_COPIED_AT"

/** The header a sign-in is prepared with, which carries the key. */
export const BRANCH_KEY_HEADER = "x-sixb-branch-key"
