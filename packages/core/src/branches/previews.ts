import type { ExecutionContext } from "../execution"
import type { BranchLogin } from "../provider-branches"
import type { SixbRuntimeContext } from "../runtime/types"
import type { HostedBranchRecord, HostedBranchStorage } from "../storage/branches"
import { BRANCH_COPY_RETRY_MS } from "./copies"
import { type BranchCopyView, toBranchCopyView } from "./copy-execution"
import type { BranchView } from "./execution"
import { previewRequester } from "./people"
import { deployedPreviewOrigin } from "./preview"
import {
  askForBranchCopy,
  branchRow,
  copyHeldBy,
  dropBranchCopy,
  inBranchTransaction,
  overMovingRows,
  writeBranch,
  writeCopy,
} from "./rows"
import { assertGitBranchName } from "./source"

/**
 * An open's answer: the preview's copy while production makes it (ask again after `retryAfterMs`,
 * and stop once its data reads failed), then what a deploy runs the preview with.
 */
export type BranchPreviewOpenResult =
  | { readonly status: "waiting"; readonly copy: BranchCopyView; readonly retryAfterMs: number }
  | { readonly status: "open"; readonly opened: BranchPreviewOpened }

export interface BranchPreviewOpened {
  /** The copy, which the preview names in `SIXB_BRANCH_COPY`. */
  readonly copy: string
  readonly branch: string
  /** Its data is production's as of then. */
  readonly takenAt: Date
  /** The copy's own login on production's database: null when production keeps copies in none. */
  readonly login: BranchLogin | null
  /** What production signs people into the preview with. */
  readonly key: string
  /** Where production expects the preview, `https://<namespace>.<previews.domain>`. */
  readonly url: string
}

/**
 * What `sixb deploy --preview` asks of production. It ships the branch's code itself, to where the
 * project's previews run: production makes the copy the preview runs on, says how to open it, and
 * signs people into what is deployed. Whoever manages the project's code may ask, the service
 * account of its CI included.
 */
export interface BranchPreviewsRuntime {
  /**
   * Asks production for the preview's copy, which gets the git branch a branch when it has none.
   * One it has stays as it is, except one that failed, which is asked for again.
   */
  create(name: string): Promise<BranchCopyView>
  /** What the branch's preview runs with, once its copy is made. */
  open(name: string): Promise<BranchPreviewOpenResult>
  /** Says the preview now serves `commit`: from here on, people are signed into it. */
  deployed(name: string, release: { readonly commit: string }): Promise<BranchView>
  /** Drops the copy of a preview that no longer runs. Does nothing without one. */
  close(name: string): Promise<void>
}

export interface BranchPreviewsDependencies {
  /** The project's branches, for someone who may manage them: anyone else is refused. */
  readonly managed: () => HostedBranchStorage
  readonly viewed: (branch: HostedBranchRecord) => Promise<BranchView>
  /** Refuses when production cannot branch its data. */
  readonly assertAvailable: () => void
  readonly previewDomain: string | null
}

const holder = { kind: "preview" } as const

export function createBranchPreviewsRuntime(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext,
  dependencies: BranchPreviewsDependencies
): BranchPreviewsRuntime {
  const { projectId } = runtime
  const { managed, viewed, assertAvailable } = dependencies

  const previewDomain = (): string => {
    if (dependencies.previewDomain) return dependencies.previewDomain
    throw new Error(
      "[Sixb] Production does not know where previews are served: deploy it once with `previews` in sixb.deploy.ts, then deploy the preview."
    )
  }

  /** The branch and its preview's copy, which `create` asked for. */
  const previewOf = async (branches: HostedBranchStorage, name: string) => {
    const branch = await branches.get({ projectId, name })
    const copy = branch && (await copyHeldBy(branches, { projectId, branch: name, holder }))
    if (!branch || !copy) {
      throw new Error(`[Sixb] '${name}' has no copy of production for a preview: create it first.`)
    }
    return { branch, copy }
  }

  return {
    async create(name) {
      managed()
      assertGitBranchName(name)
      assertAvailable()
      const requestedBy = previewRequester(execution)

      const copy = await overMovingRows(name, () =>
        inBranchTransaction(runtime, async (tx, branches) => {
          const row = await branchRow(branches, { projectId, name, createdBy: requestedBy })
          if (!row) return null

          const asked = { projectId, branch: name, holder, requestedBy, refresh: false }
          return askForBranchCopy(tx, branches, asked)
        })
      )
      return toBranchCopyView(copy)
    },

    async open(name) {
      const branches = managed()
      previewRequester(execution)
      const domain = previewDomain()

      const { branch, copy } = await previewOf(branches, name)
      if (copy.wanted === "deleted" || copy.takenAt === null) {
        return {
          status: "waiting",
          copy: toBranchCopyView(copy),
          retryAfterMs: BRANCH_COPY_RETRY_MS,
        }
      }

      return {
        status: "open",
        opened: {
          copy: copy.name,
          branch: name,
          takenAt: copy.takenAt,
          login: copy.login,
          key: branch.key,
          url: deployedPreviewOrigin(branch.namespace, domain),
        },
      }
    },

    async deployed(name, { commit }) {
      managed()
      const deployedBy = previewRequester(execution)
      previewDomain()

      const written = await overMovingRows(name, () =>
        inBranchTransaction(runtime, async (_tx, branches) => {
          const { branch, copy } = await previewOf(branches, name)
          if (copy.wanted === "deleted" || copy.takenAt === null) {
            throw new Error(
              `[Sixb] The copy the preview of '${name}' was deployed on is gone: deploy it again.`
            )
          }

          const now = new Date()
          const deployment = { commit, deployedAt: now, deployedBy }
          const deployed = await writeBranch(branches, branch, { deployment })
          // With the copy, so a worker about to drop it, unused, finds it moved on.
          return deployed && (await writeCopy(branches, copy, { lastUsedAt: now })) && deployed
        })
      )
      return viewed(written)
    },

    async close(name) {
      managed()
      previewRequester(execution)

      await overMovingRows(name, () =>
        inBranchTransaction(runtime, async (tx, branches) => {
          const branch = await branches.get({ projectId, name })
          if (!branch) return "closed"

          const copy = await copyHeldBy(branches, { projectId, branch: name, holder })
          if (copy?.wanted === "kept" && !(await dropBranchCopy(tx, branches, copy))) return null
          return writeBranch(branches, branch, { deployment: null })
        })
      )
    },
  }
}
