import { randomBytes } from "node:crypto"
import { AuthorizationError, assertAuthorized } from "../authorization"
import { branchRefusal } from "../branch-mode/refusals"
import type { ExecutionContext } from "../execution"
import { resolveRuntimeAuthorization } from "../execution/authorization"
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
import {
  BRANCH_HANDOVER_PREPARE_PATH,
  BRANCH_HANDOVER_SIGN_IN_PATH,
  type BranchHandoverPerson,
} from "./handover"
import { branchPreviewOrigin } from "./preview"
import { BRANCH_KEY_HEADER } from "./runtime"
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
  /**
   * Where people open it: its own origin under the preview domain, else its sandbox's. Null until
   * it has one.
   */
  readonly previewUrl: string | null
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
  /**
   * Lets you into a running branch: the branch prepares a session for you, and the returned URL,
   * on the branch's own origin, trades a one-time code for it. Open it within a minute.
   */
  signIn(name: string): Promise<{ readonly url: string }>
}

/** A one-time code for a branch CLI token, good for a minute, and where to trade it. */
export interface BranchCliSignIn {
  /** The branch's own origin: its preview's, which production forwards, or its sandbox's. */
  readonly origin: string
  readonly code: string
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
  const previewDomain = dependencies.source?.previewDomain ?? null
  const view = (branch: HostedBranchRecord) => toBranchView(branch, previewDomain)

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

  /**
   * Asks the branch, with its key, for a one-time code for the person asking: what a browser
   * trades on the branch's origin.
   */
  const handOver = async (name: string): Promise<BranchCliSignIn> => {
    const branches = store()
    const branch = await branches.get({ projectId, name })
    if (!branch) throw new Error(`[Sixb] There is no branch '${name}'. Open it first.`)

    if (branch.state !== "ready" || !branch.url) {
      throw new Error(`[Sixb] Branch '${name}' is not ready yet: it is ${branch.state}.`)
    }

    const person = await signingIn(runtime, execution)

    // The branch's code answers this request, and production sends it from its own network:
    // followed, a redirect would carry the key and the person anywhere production reaches.
    const response = await fetch(new URL(BRANCH_HANDOVER_PREPARE_PATH, branch.url), {
      method: "POST",
      headers: { "content-type": "application/json", [BRANCH_KEY_HEADER]: branch.key },
      body: JSON.stringify(person),
      redirect: "error",
      signal: AbortSignal.timeout(HANDOVER_TIMEOUT_MS),
    }).catch((error: unknown) => {
      if (isRefusedRedirect(error)) {
        throw new Error(
          `[Sixb] Branch '${name}' answered with a redirect, which production never follows. ` +
            "The branch's code must answer the sign-in itself."
        )
      }
      throw new Error(`[Sixb] Branch '${name}' did not answer: ${errorMessage(error)}`)
    })
    const answer = (await response.json().catch(() => null)) as {
      code?: unknown
      error?: unknown
    } | null
    if (!response.ok || typeof answer?.code !== "string") {
      // The branch's own reason, when it gave one: it is about the person, never a secret.
      const reason = typeof answer?.error === "string" ? answer.error : `HTTP ${response.status}`
      throw new Error(`[Sixb] Branch '${name}' did not let you in: ${reason}`)
    }

    return {
      origin: branchPreviewOrigin(branch, previewDomain) ?? new URL(branch.url).origin,
      code: answer.code,
    }
  }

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

    signIn: async (name) => {
      const { origin, code } = await handOver(name)

      const url = new URL(BRANCH_HANDOVER_SIGN_IN_PATH, origin)
      url.searchParams.set("code", code)
      return { url: url.toString() }
    },
  }
}

/** How long production waits for a branch to prepare a session. */
const HANDOVER_TIMEOUT_MS = 10_000

/** The person signing in, as production knows them: who the branch lets in. */
async function signingIn(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext
): Promise<BranchHandoverPerson> {
  const requester = execution.requestedBy
  if (requester?.type !== "user") {
    throw new AuthorizationError("branch:person", "[Sixb] Only a person signs into a branch.")
  }
  const auth = runtime.storage.auth
  if (!auth) throw new Error("[Sixb] Signing into a branch takes storage.auth's members.")

  const user = await auth.users.getById({ projectId: runtime.projectId, id: requester.id })
  if (!user || user.status !== "active") {
    throw new Error(`[Sixb] '${requester.id}' is not an active member.`)
  }
  const memberships = await auth.groupMemberships.listForUser({
    projectId: runtime.projectId,
    userId: user.id,
  })
  const groupIds = memberships.map((membership) => membership.groupId)

  // The branch holds a person in their groups once, for every session of theirs there: all of
  // them, or a narrower token would narrow the browser's session too. A personal access token
  // acting in fewer would let a session in wider than itself, so it signs nobody in.
  const resolved = resolveRuntimeAuthorization(runtime.runtimeAuthorization)
  if (resolved.type === "principal") {
    const acting = new Set(resolved.context.groupIds)
    if (groupIds.some((groupId) => !acting.has(groupId))) {
      const limited = groupIds.filter((groupId) => acting.has(groupId))
      throw new AuthorizationError(
        "branch:all-groups",
        `[Sixb] Signing into a branch needs a token that acts with all your groups: this one is ${
          limited.length > 0 ? `limited to ${wordList(limited)}` : "in none of them"
        }. Sign in again with \`sixb login\`.`
      )
    }
  }

  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName ?? null,
    groupIds,
  }
}

/** `a`, `a and b`, `a, b and c`. */
function wordList(words: readonly string[]): string {
  return words.length < 2
    ? words.join("")
    : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `fetch` refusing a redirect, under `redirect: "error"`. */
function isRefusedRedirect(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "UnexpectedRedirect"
}

/**
 * Who may open, view, refresh, stop, delete and sign into branches: whoever manages the project's
 * code. A branch holds all of production's data, so the people who reach one are those trusted
 * with all of it.
 */
export function assertMayManageBranches(runtime: SixbRuntimeContext): void {
  assertAuthorized(runtime, { kind: "source.manage" })
}

export function toBranchView(branch: HostedBranchRecord, previewDomain: string | null): BranchView {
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
    previewUrl: branchPreviewOrigin(branch, previewDomain),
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
