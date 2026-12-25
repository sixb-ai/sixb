import { branchRefusal } from "../branch-mode/refusals"
import type { ExecutionContext } from "../execution"
import type { AuthorizablePrincipal } from "../execution/types"
import type { SixbRuntimeContext } from "../runtime/types"
import type {
  HostedBranchCopyRecord,
  HostedBranchDeployment,
  HostedBranchRecord,
  HostedBranchStorage,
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
import { deployedPreviewOrigin } from "./preview"
import { type BranchPreviewsRuntime, createBranchPreviewsRuntime } from "./previews"
import { dropBranch, inBranchTransaction, keptBranches, overMovingRows } from "./rows"
import { BRANCH_KEY_HEADER } from "./runtime"

/** A branch as the people who manage branches see it: never its key. */
export interface BranchView {
  readonly name: string
  /** Who first asked for one of its copies. */
  readonly createdBy: AuthorizablePrincipal
  /**
   * The git branch's head when production last read the remote: a push moves it. Null while the
   * remote has no such branch, or production knows no repository.
   */
  readonly remoteCommit: string | null
  /** The preview `sixb deploy --preview` runs for it, or null. */
  readonly deployment: HostedBranchDeployment | null
  /** Where people open its preview: its own origin, or null while none is deployed. */
  readonly previewUrl: string | null
  /**
   * Its copies of production, by name: its preview's, each person's, and each conversation's. Two
   * runtimes of the branch never share one.
   */
  readonly copies: readonly BranchCopyView[]
}

/**
 * The branches next to production. A branch's code runs on copies of production's data, which
 * production's own providers hold: its preview's (`previews`), and one for each person or agent
 * that runs it (`copies`). A branch exists while it has one. A branch worker
 * (`sixb serve worker branches`) makes and drops them: these only say what is wanted.
 */
export interface BranchesRuntime {
  /** The copies people and their agents run branches on, on their own computers. */
  readonly copies: BranchCopiesRuntime
  /** What `sixb deploy --preview` asks of production. */
  readonly previews: BranchPreviewsRuntime
  list(): Promise<readonly BranchView[]>
  get(name: string): Promise<BranchView | null>
  /**
   * Drops all of its copies, everyone's, then forgets it. Its deployed preview has no data from
   * then on: `sixb deploy --destroy-preview` takes it down.
   */
  delete(name: string): Promise<void>
  /**
   * Lets you into a deployed preview: it prepares a session for you, and the returned URL, on its
   * own origin, trades a one-time code for it. Open it within a minute.
   */
  signIn(name: string): Promise<{ readonly url: string }>
  /**
   * Lets a program of yours into a deployed preview, as `sixb use` does: it prepares a session for
   * you, and the program trades the one-time code, on the preview's own origin
   * (`POST /api/branch-handover/token`), for a branch CLI token, within a minute.
   */
  signInCli(name: string): Promise<BranchCliSignIn>
}

/** A one-time code for a branch CLI token, good for a minute, and where to trade it. */
export interface BranchCliSignIn {
  /** The preview's own origin. */
  readonly origin: string
  readonly code: string
}

export interface BranchesRuntimeDependencies {
  /** Where deployed previews are served, or null when production deploys none. */
  readonly previewDomain: string | null
  /** What production lacks to branch its data: no copy is made. */
  readonly unavailable: () => BranchesUnavailable | null
}

export function createBranchesRuntime(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext,
  dependencies: BranchesRuntimeDependencies
): BranchesRuntime {
  const { projectId } = runtime
  const { previewDomain } = dependencies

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

  /** What each of the ready copies adds to production's database, for a storage that says. */
  const sizesOf = async (copies: readonly HostedBranchCopyRecord[]): Promise<CopySizes> => {
    const ready = copies.filter((copy) => copy.wanted === "kept" && copy.takenAt !== null)
    const names = ready.map((copy) => copy.name)
    return (await runtime.storage.branches?.sizes?.(names)) ?? new Map()
  }

  const viewed = async (branch: HostedBranchRecord): Promise<BranchView> => {
    const copies = await managed().listCopies({ projectId, branch: branch.name })
    return toBranchView(branch, copies, await sizesOf(copies), previewDomain)
  }

  const assertAvailable = (): void => {
    const unavailable = dependencies.unavailable()
    if (unavailable) throw new Error(`[Sixb] Branches need ${unavailable.message}.`)
  }

  /**
   * Asks the preview, with its key, for a one-time code for the person asking: what both a browser
   * and a program trade on its origin.
   */
  const handOver = async (name: string): Promise<BranchCliSignIn> => {
    const branch = await managed().get({ projectId, name })
    const origin = branch && previewOrigin(branch, previewDomain)
    if (!origin) {
      throw new Error(
        `[Sixb] '${name}' has no preview: deploy one with \`sixb deploy --preview ${name}\`.`
      )
    }

    const person = await signingInPerson(runtime, execution)

    // The branch's code answers this request, and production sends it from its own network:
    // followed, a redirect would carry the key and the person anywhere production reaches.
    const response = await fetch(new URL(BRANCH_HANDOVER_PREPARE_PATH, origin), {
      method: "POST",
      headers: { "content-type": "application/json", [BRANCH_KEY_HEADER]: branch.key },
      body: JSON.stringify(person),
      redirect: "error",
      signal: AbortSignal.timeout(HANDOVER_TIMEOUT_MS),
    }).catch((error: unknown) => {
      if (isRefusedRedirect(error)) {
        throw new Error(
          `[Sixb] The preview of '${name}' answered with a redirect, which production never follows. ` +
            "The branch's code must answer the sign-in itself."
        )
      }
      throw new Error(`[Sixb] The preview of '${name}' did not answer: ${errorMessage(error)}`)
    })
    const answer = (await response.json().catch(() => null)) as {
      code?: unknown
      error?: unknown
    } | null
    if (!response.ok || typeof answer?.code !== "string") {
      // The preview's own reason, when it gave one: it is about the person, never a secret.
      const reason = typeof answer?.error === "string" ? answer.error : `HTTP ${response.status}`
      throw new Error(`[Sixb] The preview of '${name}' did not let you in: ${reason}`)
    }

    return { origin, code: answer.code }
  }

  return {
    copies: createBranchCopiesRuntime(runtime, execution, { managed, assertAvailable }),

    previews: createBranchPreviewsRuntime(runtime, execution, {
      managed,
      viewed,
      assertAvailable,
      previewDomain,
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
      const sizes = await sizesOf(copies)
      return branches.map((branch) =>
        toBranchView(
          branch,
          copies.filter((copy) => copy.branch === branch.name),
          sizes,
          previewDomain
        )
      )
    },

    get: async (name) => {
      const branch = await managed().get({ projectId, name })
      return branch ? viewed(branch) : null
    },

    // Each runtime on one of its copies learns at its next word.
    delete: async (name) => {
      managed()
      branchPerson(execution, "manages branches")

      await overMovingRows(name, () =>
        inBranchTransaction(runtime, async (tx, branches) => {
          const branch = await branches.get({ projectId, name })
          if (!branch) throw new Error(`[Sixb] There is no branch '${name}'.`)
          return dropBranch(tx, branches, branch)
        })
      )
    },

    signIn: async (name) => {
      const { origin, code } = await handOver(name)

      const url = new URL(BRANCH_HANDOVER_SIGN_IN_PATH, origin)
      url.searchParams.set("code", code)
      return { url: url.toString() }
    },

    signInCli: (name) => handOver(name),
  }
}

/** How long production waits for a preview to prepare a session. */
const HANDOVER_TIMEOUT_MS = 10_000

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `fetch` refusing a redirect, under `redirect: "error"`. */
function isRefusedRedirect(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === "UnexpectedRedirect"
}

/** Where the branch's preview is served, or null while none is deployed. */
function previewOrigin(branch: HostedBranchRecord, previewDomain: string | null): string | null {
  if (!branch.deployment || !previewDomain) return null
  return deployedPreviewOrigin(branch.namespace, previewDomain)
}

/** Bytes by copy name. */
type CopySizes = ReadonlyMap<string, number>

function toBranchView(
  branch: HostedBranchRecord,
  copies: readonly HostedBranchCopyRecord[],
  sizes: CopySizes,
  previewDomain: string | null
): BranchView {
  return {
    name: branch.name,
    createdBy: branch.createdBy,
    remoteCommit: branch.remoteCommit,
    deployment: branch.deployment,
    previewUrl: previewOrigin(branch, previewDomain),
    copies: copies.map((copy) => toBranchCopyView(copy, sizes.get(copy.name))),
  }
}
