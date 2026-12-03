import { randomBytes } from "node:crypto"
import { AuthorizationError, assertAuthorized } from "../authorization"
import { branchRefusal } from "../branch-mode/refusals"
import type { ExecutionContext } from "../execution"
import type { SixbRuntimeContext } from "../runtime/types"
import type {
  HostedBranchChanges,
  HostedBranchError,
  HostedBranchRecord,
  HostedBranchState,
  HostedBranchStorage,
  HostedBranchWanted,
} from "../storage/branches"
import { branchNamespaceName, loadedCopy } from "./data"
import type { BranchesUnavailable } from "./hosting"
import { assertGitBranchName, type ProjectSource } from "./source"

/** How often a write retries over a row its worker moved on meanwhile. */
const WANT_ATTEMPTS = 5

/** A branch as the people who manage branches see it: never its key or its sandbox's address. */
export interface BranchView {
  readonly name: string
  /** Whether its sandbox runs it, or whether it is being deleted. */
  readonly wanted: HostedBranchWanted
  /** Where its sandbox's runtime is. */
  readonly state: HostedBranchState
  readonly createdBy: string
  readonly generation: number | null
  readonly commit: string | null
  /** Why its sandbox's runtime isn't serving. */
  readonly error: HostedBranchError | null
  /** Why production could not read the repository's branches, while the branch waits for it. */
  readonly remoteError: string | null
  /** What its creator should know: its machine reached its provider's time limit. */
  readonly notices: readonly BranchViewNotice[]
  /** The git branch's head when production last read the remote, or null before: a push moves it. */
  readonly remoteCommit: string | null
  /** Its copy of production's data. */
  readonly data: BranchDataView
  /**
   * Whether a branch worker holds it now. What is wanted of it, a copy or its sandbox, waits for
   * one otherwise.
   */
  readonly claimed: boolean
  /** When someone last created, started or refreshed it. */
  readonly openedAt: Date
  /** When someone last used it: its sandbox stops 20 minutes after, the branch goes 14 days after. */
  readonly lastSeenAt: Date
}

/**
 * A branch's copy of production's data: on its way (a first copy, or a refresh), there and taken
 * at `takenAt`, or failed, until someone asks for it again.
 */
export type BranchDataView =
  | { readonly state: "copying" }
  | { readonly state: "ready"; readonly takenAt: Date }
  | { readonly state: "failed"; readonly error: string }

/** A notice the branch worker writes. */
export interface BranchViewNotice {
  readonly code: "machine-ended"
  readonly message: string
}

/**
 * The branches next to production. Creating one branches production's data in production's own
 * providers; its code runs on that data in its sandbox once started. Refreshing branches the data
 * again, which discards what the branch wrote; deleting drops its sandbox and its data. A branch
 * worker (`sixb serve worker branches`) does the work: these only say what is wanted.
 */
export interface BranchesRuntime {
  list(): Promise<readonly BranchView[]>
  get(name: string): Promise<BranchView | null>
  /**
   * Creates the git branch's branch: production's providers branch the data they hold, as it is
   * now. One that exists stays as it is, except a copy that failed, which is asked for again.
   * Nothing runs it yet: `start` runs it in its sandbox.
   */
  create(name: string): Promise<BranchView>
  /**
   * Runs the branch's code in its sandbox, from its pushed git branch, once its data is copied. It
   * stays up while someone reaches it. A copy that failed waits for `create` or `refresh`.
   */
  start(name: string): Promise<BranchView>
  /**
   * Takes a new copy of production for it. What the branch wrote is discarded; its sandbox, when it
   * runs, starts again on the new copy.
   */
  refresh(name: string): Promise<BranchView>
  /** Stops its sandbox. Its data stays. */
  stop(name: string): Promise<BranchView>
  /** Drops its sandbox and its data, then forgets it. */
  delete(name: string): Promise<BranchView>
}

export interface BranchesRuntimeDependencies {
  readonly source: ProjectSource | null
  /** What production lacks to branch its data: no branch is created, nor copied again. */
  readonly unavailable: () => BranchesUnavailable | null
  /** What production lacks to run a branch in a sandbox: no branch starts. */
  readonly sandboxUnavailable: () => BranchesUnavailable | null
}

export function createBranchesRuntime(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext,
  dependencies: BranchesRuntimeDependencies
): BranchesRuntime {
  const { projectId } = runtime
  const view = (branch: HostedBranchRecord) => toBranchView(branch)

  const store = (): HostedBranchStorage => {
    assertMayManageBranches(runtime)
    return hostedStorage()
  }

  const hostedStorage = (): HostedBranchStorage => {
    if (runtime.branch) {
      throw branchRefusal(
        runtime.branch,
        "branches are managed in production, not from another branch. Do it in production."
      )
    }
    if (!runtime.storage.hostedBranches) {
      throw new Error(
        "[Sixb] Production's storage keeps no branches: use @sixb/pg for production's storage."
      )
    }
    return runtime.storage.hostedBranches
  }

  /**
   * Writes what is wanted over the row as read, again if its worker moved it on meanwhile: a
   * write never lands on a row it did not check. `refuse` names why a row takes no such write.
   */
  const want = async (
    name: string,
    changes: (branch: HostedBranchRecord) => HostedBranchChanges,
    refuse: (branch: HostedBranchRecord) => string | null = () => null
  ): Promise<BranchView> => {
    const branches = store()
    openingPerson(execution, "manages branches")

    for (let attempt = 0; attempt < WANT_ATTEMPTS; attempt += 1) {
      const branch = await branches.get({ projectId, name })
      if (!branch) throw new Error(`[Sixb] There is no branch '${name}'. Create it first.`)

      const refusal = refuse(branch)
      if (refusal) throw new Error(`[Sixb] Branch '${name}' ${refusal}`)

      const written = await branches.update(
        { projectId, name, revision: branch.revision, at: new Date() },
        changes(branch)
      )
      if (written) return view(written)
    }
    throw new Error(`[Sixb] Branch '${name}' kept changing: try again.`)
  }

  const deleting = (branch: HostedBranchRecord) =>
    branch.wanted === "deleted" ? "is being deleted. Create it again once it is gone." : null

  return {
    list: async () => {
      // Storage that holds no branches holds none to list: the Console says what is missing.
      if (!runtime.storage.hostedBranches) {
        assertMayManageBranches(runtime)
        return []
      }

      const branches = store()
      openingPerson(execution, "manages branches")
      return (await branches.list({ projectId })).map(view)
    },

    get: async (name) => {
      const branch = await store().get({ projectId, name })
      return branch ? view(branch) : null
    },

    create: async (name) => {
      const branches = store()
      assertGitBranchName(name)
      refuseUnavailable(dependencies.unavailable())

      const now = new Date()
      const { branch, created } = await branches.create(
        newBranch(projectId, name, openingPerson(execution, "creates a branch"), now)
      )
      if (created) return view(branch)

      // Asked for again, it is used now; a copy that failed is taken again.
      return want(
        name,
        (current) => ({
          openedAt: now,
          lastSeenAt: now,
          ...(current.copyError === null ? {} : { copyRequestedAt: now, copyError: null }),
        }),
        deleting
      )
    },

    start: async (name) => {
      store()
      refuseUnavailable(dependencies.unavailable())
      refuseUnavailable(dependencies.sandboxUnavailable(), "A branch's preview needs")

      const now = new Date()
      return want(
        name,
        (branch) => ({
          openedAt: now,
          lastSeenAt: now,
          wanted: "running",
          // A runtime that failed and stopped starts over: its old failure would read as the code
          // failing to start again.
          ...(branch.state === "failed" && branch.wanted !== "running"
            ? { state: "stopped" as const, error: null }
            : {}),
        }),
        deleting
      )
    },

    refresh: async (name) => {
      store()
      refuseUnavailable(dependencies.unavailable())

      const now = new Date()
      return want(
        name,
        () => ({ openedAt: now, lastSeenAt: now, copyRequestedAt: now, copyError: null }),
        deleting
      )
    },

    stop: (name) => want(name, () => ({ wanted: "stopped" }), deleting),

    delete: (name) => want(name, () => ({ wanted: "deleted" })),
  }
}

/**
 * Who may open, view, refresh, stop, delete and sign into branches: whoever manages the project's
 * code. A branch holds all of production's data, so the people who reach one are those trusted
 * with all of it.
 */
export function assertMayManageBranches(runtime: SixbRuntimeContext): void {
  assertAuthorized(runtime, { kind: "source.manage" })
}

export function toBranchView(branch: HostedBranchRecord): BranchView {
  return {
    name: branch.name,
    wanted: branch.wanted,
    state: branch.state,
    createdBy: branch.createdBy,
    generation: branch.generation,
    commit: branch.commit,
    error: branch.error,
    remoteError: branch.remoteError,
    notices: branch.notices.filter(
      (notice): notice is BranchViewNotice => notice.code === "machine-ended"
    ),
    remoteCommit: branch.remoteCommit,
    data: dataView(branch),
    claimed: branch.owner !== null && (branch.leaseExpiresAt?.getTime() ?? 0) > Date.now(),
    openedAt: branch.openedAt,
    lastSeenAt: branch.lastSeenAt,
  }
}

/** Its copy, as `BranchDataView` says it: failed first, then on its way, then there. */
function dataView(branch: HostedBranchRecord): BranchDataView {
  if (branch.copyError !== null) return { state: "failed", error: branch.copyError }

  const copy = loadedCopy(branch)
  return copy ? { state: "ready", takenAt: copy.takenAt } : { state: "copying" }
}

/** Refuses what production lacks something for, saying what. */
function refuseUnavailable(unavailable: BranchesUnavailable | null, needs = "Branches need"): void {
  if (unavailable) throw new Error(`[Sixb] ${needs} ${unavailable.message}.`)
}

/**
 * The person creating, attaching or managing a branch: branches are people's, so a service
 * account's token does none of it.
 */
function openingPerson(execution: ExecutionContext, doing = "works on a branch"): string {
  const person = execution.requestedBy
  if (person?.type !== "user") {
    throw new AuthorizationError(
      "branch:person",
      `[Sixb] A person ${doing}, not a service account: sign in as one.`
    )
  }
  return person.id
}

/** A branch's first row: its copy asked for, nothing running it. */
function newBranch(
  projectId: string,
  name: string,
  createdBy: string,
  now: Date
): Omit<HostedBranchRecord, "updatedAt" | "revision"> {
  return {
    projectId,
    name,
    namespace: branchNamespaceName(name),
    wanted: "stopped",
    state: "stopped",
    createdBy,
    key: randomBytes(32).toString("base64url"),
    port: null,
    sandbox: null,
    url: null,
    generation: null,
    commit: null,
    error: null,
    data: null,
    copyRequestedAt: now,
    copyError: null,
    remoteCommit: null,
    remoteError: null,
    attachment: null,
    notices: [],
    owner: null,
    leaseExpiresAt: null,
    createdAt: now,
    openedAt: now,
    lastSeenAt: now,
  }
}
