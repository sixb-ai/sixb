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
import { branchNamespaceName } from "./data"
import { assertGitBranchName, type ProjectSource } from "./source"

/** How often a write retries over a row its worker moved on meanwhile. */
const WANT_ATTEMPTS = 5

/** A branch as the people who manage branches see it: never its key or its sandbox's address. */
export interface BranchView {
  readonly name: string
  readonly wanted: HostedBranchWanted
  readonly state: HostedBranchState
  readonly createdBy: string
  readonly generation: number | null
  readonly commit: string | null
  readonly error: HostedBranchError | null
  /** Why production could not read the repository's branches, while the branch waits for it. */
  readonly remoteError: string | null
  /** What its creator should know: its machine reached its provider's time limit. */
  readonly notices: readonly BranchViewNotice[]
  /**
   * The remote branch its code comes from: the git branch, or the remote's default branch until
   * its first push. Null until production read the remote.
   */
  readonly remoteBranch: string | null
  /** The commit `remoteBranch` was at when production last read the remote: a push moves it. */
  readonly remoteCommit: string | null
  /** The copy it runs on: when production took it. */
  readonly data: { readonly takenAt: Date } | null
  readonly refreshRequestedAt: Date | null
  readonly openedAt: Date
  readonly lastSeenAt: Date
}

/** A notice the branch worker writes. */
export interface BranchViewNotice {
  readonly code: "machine-ended"
  readonly message: string
}

/**
 * The branches that run next to production. Opening one branches production's data in production's
 * own providers and runs the git branch's code on it; refreshing branches it again, which discards
 * what the branch wrote; deleting drops its sandbox and its data. A branch worker
 * (`sixb serve worker branches`) does the work: these only say what is wanted.
 */
export interface BranchesRuntime {
  list(): Promise<readonly BranchView[]>
  get(name: string): Promise<BranchView | null>
  /**
   * Starts the git branch: opens it when production has none by that name, branching production's
   * data, or runs it again when stopped. It stays up while someone reaches it.
   */
  start(name: string): Promise<BranchView>
  /** Takes a new copy of production for it. What the branch wrote is discarded. */
  refresh(name: string): Promise<BranchView>
  /** Stops its runtime. Its copy stays, until it goes 14 days unopened. */
  stop(name: string): Promise<BranchView>
  /** Drops its sandbox and its data, then forgets it. */
  delete(name: string): Promise<BranchView>
}

export interface BranchesRuntimeDependencies {
  readonly source: ProjectSource | null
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
        "branches are opened in production, not from another branch. Open it in production."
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
      if (!branch) throw new Error(`[Sixb] There is no branch '${name}'. Open it first.`)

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
    branch.wanted === "deleted" ? "is being deleted. Open it again once it is gone." : null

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

    start: async (name) => {
      const branches = store()
      assertGitBranchName(name)
      if (!dependencies.source) {
        throw new Error(
          "[Sixb] Branches run the project's code from its repository: name it with createSixb({ source: { repository } })."
        )
      }

      const now = new Date()
      const { branch, created } = await branches.create(
        newBranch(projectId, name, openingPerson(execution), now, false)
      )
      if (created) return view(branch)

      return want(name, (current) => reopened(current, now), deleting)
    },

    refresh: (name) => {
      const now = new Date()
      return want(
        name,
        () => ({ wanted: "running", refreshRequestedAt: now, lastSeenAt: now }),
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
    remoteBranch: branch.remoteBranch,
    remoteCommit: branch.remoteCommit,
    data: branch.data && { takenAt: branch.data.takenAt },
    refreshRequestedAt: branch.refreshRequestedAt,
    openedAt: branch.openedAt,
    lastSeenAt: branch.lastSeenAt,
  }
}

/**
 * The person opening, attaching or managing a branch: branches are people's, so a service
 * account's token does none of it.
 */
function openingPerson(execution: ExecutionContext, doing = "opens a branch"): string {
  const person = execution.requestedBy
  if (person?.type !== "user") {
    throw new AuthorizationError(
      "branch:person",
      `[Sixb] A person ${doing}, not a service account: sign in as one.`
    )
  }
  return person.id
}

/** A branch's first row: wanted running, its copy yet to take. */
function newBranch(
  projectId: string,
  name: string,
  createdBy: string,
  now: Date,
  followsDefaultBranch: boolean
): Omit<HostedBranchRecord, "updatedAt" | "revision"> {
  return {
    projectId,
    name,
    namespace: branchNamespaceName(name),
    wanted: "running",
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
    refreshRequestedAt: null,
    remoteCommit: null,
    remoteError: null,
    remoteBranch: null,
    followsDefaultBranch,
    attachment: null,
    notices: [],
    owner: null,
    leaseExpiresAt: null,
    createdAt: now,
    openedAt: now,
    lastSeenAt: now,
  }
}

/**
 * What opening a branch again writes. One that failed and stopped, its machine lost or its git
 * branch missing, starts over: nothing holds it, and its old failure would read as the code
 * failing to start again.
 */
function reopened(branch: HostedBranchRecord, now: Date): HostedBranchChanges {
  return {
    wanted: "running",
    openedAt: now,
    lastSeenAt: now,
    ...(branch.state === "failed" && branch.wanted !== "running"
      ? { state: "stopped" as const, error: null }
      : {}),
  }
}
