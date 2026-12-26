import { branchRefusal } from "../branch-mode/refusals"
import type { ExecutionContext } from "../execution"
import type { SixbRuntimeContext } from "../runtime/types"
import type {
  HostedBranchChanges,
  HostedBranchCopyRecord,
  HostedBranchError,
  HostedBranchRecord,
  HostedBranchState,
  HostedBranchStorage,
  HostedBranchWanted,
} from "../storage/branches"
import {
  type BranchCopiesRuntime,
  type BranchCopyView,
  createBranchCopiesRuntime,
  toBranchCopyView,
} from "./copy-execution"
import { BRANCH_HANDOVER_PREPARE_PATH, BRANCH_HANDOVER_SIGN_IN_PATH } from "./handover"
import type { BranchesUnavailable } from "./hosting"
import { assertMayManageBranches, branchPerson, signingInPerson } from "./people"
import { branchPreviewOrigin } from "./preview"
import {
  askForBranchCopy,
  branchRow,
  inBranchTransaction,
  keptBranches,
  overMovingRows,
} from "./rows"
import { BRANCH_KEY_HEADER } from "./runtime"
import { assertGitBranchName, type ProjectSource } from "./source"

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
  /**
   * Where people open it: its own origin under the preview domain, else its sandbox's. Null until
   * it has one.
   */
  readonly previewUrl: string | null
  /**
   * Its copies of production, by name: its preview's, each person's, and each conversation's. Two
   * runtimes of the branch never share one.
   */
  readonly copies: readonly BranchCopyView[]
  /** Whether a branch worker runs its sandbox now. What is wanted of it waits for one otherwise. */
  readonly claimed: boolean
  /** When someone last created, started or refreshed its preview. */
  readonly openedAt: Date
  /** When someone last used its preview, whose sandbox stops 20 minutes after. */
  readonly lastSeenAt: Date
}

/** A notice the branch worker writes. */
export interface BranchViewNotice {
  readonly code: "machine-ended"
  readonly message: string
}

/**
 * The branches next to production. A branch's code runs on copies of production's data, which
 * production's own providers hold: its preview's, once created, and one for each person or agent
 * that runs it (`copies`). A branch worker (`sixb serve worker branches`) does the work: these only
 * say what is wanted.
 */
export interface BranchesRuntime {
  /** The copies people and their agents run branches on, on their own computers. */
  readonly copies: BranchCopiesRuntime
  list(): Promise<readonly BranchView[]>
  get(name: string): Promise<BranchView | null>
  /**
   * Creates the git branch's preview: production's providers copy the data they hold for it, as it
   * is now. One that exists stays as it is, except a copy that failed, which is asked for again.
   * Nothing runs yet: `start` runs it.
   */
  create(name: string): Promise<BranchView>
  /**
   * Runs the branch's preview in its sandbox, from its pushed git branch, once its copy is made. It
   * stays up while someone reaches it.
   */
  start(name: string): Promise<BranchView>
  /**
   * Takes a new copy of production for its preview, which starts again on it when it runs. What the
   * preview wrote is discarded. Nobody else's copy changes.
   */
  refresh(name: string): Promise<BranchView>
  /** Stops its preview, which keeps its data. */
  stop(name: string): Promise<BranchView>
  /** Drops its sandbox and all of its copies, everyone's, then forgets it. */
  delete(name: string): Promise<BranchView>
  /**
   * Lets you into a running preview: it prepares a session for you, and the returned URL, on its
   * own origin, trades a one-time code for it. Open it within a minute.
   */
  signIn(name: string): Promise<{ readonly url: string }>
  /**
   * Lets a program of yours into a running preview, as `sixb use` does: it prepares a session for
   * you, and the program trades the one-time code, on the preview's own origin
   * (`POST /api/branch-handover/token`), for a branch CLI token, within a minute.
   */
  signInCli(name: string): Promise<BranchCliSignIn>
}

/** A one-time code for a branch CLI token, good for a minute, and where to trade it. */
export interface BranchCliSignIn {
  /** The branch's own origin: its preview's, which production forwards, or its sandbox's. */
  readonly origin: string
  readonly code: string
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
  const previewDomain = dependencies.source?.previewDomain ?? null
  const view = (branch: HostedBranchRecord, copies: readonly HostedBranchCopyRecord[]) =>
    toBranchView(branch, copies, previewDomain)

  /** The branches production keeps, for someone who may manage them. */
  const managed = (): HostedBranchStorage => {
    assertMayManageBranches(runtime)
    if (runtime.branch) {
      throw branchRefusal(
        runtime.branch,
        "branches are managed in production, not from another branch. Do it in production."
      )
    }
    return keptBranches(runtime.storage)
  }

  const viewed = async (branch: HostedBranchRecord): Promise<BranchView> =>
    view(branch, await managed().listCopies({ projectId, branch: branch.name }))

  /** Writes what is wanted over the row as read, again if its worker moved it on meanwhile. */
  const want = async (
    name: string,
    changes: (branch: HostedBranchRecord) => HostedBranchChanges
  ): Promise<BranchView> => {
    const branches = managed()
    branchPerson(execution, "manages branches")

    const written = await overMovingRows(name, async () => {
      const branch = await branches.get({ projectId, name })
      if (!branch) throw new Error(`[Sixb] There is no branch '${name}'. Create it first.`)
      return write(branches, branch, changes(branch))
    })
    return viewed(written)
  }

  /**
   * Writes what is wanted of a preview with its copy, asked for when it has none, when it failed,
   * and on a refresh: together, so a preview never waits for a copy nobody asked for.
   */
  const wantPreview = async (
    name: string,
    input: {
      readonly create?: boolean
      readonly refresh?: boolean
      readonly changes?: (branch: HostedBranchRecord) => HostedBranchChanges
    }
  ): Promise<BranchView> => {
    const person = branchPerson(execution, "manages branches")
    const ref = { projectId, name }

    const written = await overMovingRows(name, () =>
      inBranchTransaction(runtime, async (tx, branches) => {
        if (!input.create && !(await branches.get(ref))) {
          throw new Error(`[Sixb] There is no branch '${name}'. Create it first.`)
        }
        const branch = await branchRow(branches, { ...ref, createdBy: person })
        if (!branch) return null

        const copy = await askForBranchCopy(tx, branches, {
          projectId,
          branch: name,
          holder: { kind: "preview" },
          requestedBy: person,
          refresh: input.refresh ?? false,
        })
        if (!copy) return null

        const now = new Date()
        const changes = { openedAt: now, lastSeenAt: now, ...input.changes?.(branch) }
        return write(branches, branch, changes)
      })
    )
    return viewed(written)
  }

  const write = (
    branches: HostedBranchStorage,
    branch: HostedBranchRecord,
    changes: HostedBranchChanges
  ) => {
    const { name, revision } = branch
    return branches.update({ projectId, name, revision, at: new Date() }, changes)
  }

  /**
   * Asks the preview, with its key, for a one-time code for the person asking: what both a browser
   * and a program trade on its origin.
   */
  const handOver = async (name: string): Promise<BranchCliSignIn> => {
    const branch = await managed().get({ projectId, name })
    if (!branch) throw new Error(`[Sixb] There is no branch '${name}'. Create it first.`)
    if (branch.wanted !== "running") {
      throw new Error(`[Sixb] The preview of '${name}' does not run: start it first.`)
    }
    if (branch.state !== "ready" || !branch.url) {
      throw new Error(`[Sixb] Branch '${name}' is not ready yet: it is ${branch.state}.`)
    }

    const person = await signingInPerson(runtime, execution)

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
    copies: createBranchCopiesRuntime(runtime, execution, {
      managed,
      assertAvailable: () => refuseUnavailable(dependencies.unavailable()),
    }),

    list: async () => {
      // Storage that holds no branches holds none to list: the Console says what is missing.
      if (!runtime.storage.hostedBranches) {
        assertMayManageBranches(runtime)
        return []
      }

      const kept = managed()
      branchPerson(execution, "manages branches")
      const [branches, copies] = await Promise.all([
        kept.list({ projectId }),
        kept.listCopies({ projectId }),
      ])
      return branches.map((branch) =>
        view(
          branch,
          copies.filter((copy) => copy.branch === branch.name)
        )
      )
    },

    get: async (name) => {
      const branch = await managed().get({ projectId, name })
      return branch ? viewed(branch) : null
    },

    create: async (name) => {
      managed()
      assertGitBranchName(name)
      refuseUnavailable(dependencies.unavailable())
      return wantPreview(name, { create: true })
    },

    start: async (name) => {
      managed()
      refuseUnavailable(dependencies.unavailable())
      refuseUnavailable(dependencies.sandboxUnavailable(), "A branch's preview needs")

      return wantPreview(name, {
        changes: (branch) => ({
          wanted: "running",
          // A runtime that failed and stopped starts over: its old failure would read as the code
          // failing to start again.
          ...(branch.state === "failed" && branch.wanted !== "running"
            ? { state: "stopped" as const, error: null }
            : {}),
        }),
      })
    },

    refresh: async (name) => {
      managed()
      refuseUnavailable(dependencies.unavailable())
      return wantPreview(name, { refresh: true })
    },

    stop: (name) =>
      want(name, (branch) => {
        if (branch.wanted === "deleted") {
          throw new Error(
            `[Sixb] Branch '${name}' is being deleted. Create it again once it is gone.`
          )
        }
        return { wanted: "stopped" }
      }),

    // Its worker drops its copies next: each runtime on one learns at its next word.
    delete: (name) => want(name, () => ({ wanted: "deleted" })),

    signIn: async (name) => {
      const { origin, code } = await handOver(name)

      const url = new URL(BRANCH_HANDOVER_SIGN_IN_PATH, origin)
      url.searchParams.set("code", code)
      return { url: url.toString() }
    },

    signInCli: (name) => handOver(name),
  }
}

/** Refuses what production lacks something for, saying what. */
function refuseUnavailable(unavailable: BranchesUnavailable | null, needs = "Branches need"): void {
  if (unavailable) throw new Error(`[Sixb] ${needs} ${unavailable.message}.`)
}

/** How long production waits for a branch to prepare a session. */
const HANDOVER_TIMEOUT_MS = 10_000

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `fetch` refusing a redirect, under `redirect: "error"`. */
function isRefusedRedirect(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "UnexpectedRedirect"
}

export function toBranchView(
  branch: HostedBranchRecord,
  copies: readonly HostedBranchCopyRecord[],
  previewDomain: string | null
): BranchView {
  return {
    name: branch.name,
    wanted: branch.wanted,
    state: branch.state,
    createdBy: branch.createdBy,
    generation: branch.generation,
    commit: branch.commit,
    error: branch.error,
    remoteError: branch.remoteError,
    notices: branch.notices,
    remoteCommit: branch.remoteCommit,
    previewUrl: branchPreviewOrigin(branch, previewDomain),
    copies: copies.map(toBranchCopyView),
    claimed: branch.owner !== null && (branch.leaseExpiresAt?.getTime() ?? 0) > Date.now(),
    openedAt: branch.openedAt,
    lastSeenAt: branch.lastSeenAt,
  }
}
