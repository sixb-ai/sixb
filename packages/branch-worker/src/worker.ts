import type { SixbHostView } from "@sixb/core"
import {
  branchesUnavailable,
  copyNeedsWork,
  dropBranchCopy,
  inBranchTransaction,
  requestBranchCopyWork,
  runtimeOnCopy,
} from "@sixb/core/internal/branches"
import { Worker, waitUnlessAborted } from "@sixb/core/internal/workers"
import type {
  HostedBranchCopyRecord,
  HostedBranchRecord,
  HostedBranchStorage,
} from "@sixb/core/storage"
import { BranchCopyWorker, copyRefusal } from "./copies"
import { BranchMirror } from "./mirror"

const DAY_MS = 24 * 60 * 60_000

/**
 * A copy nothing runs on for this long is deleted. A deployed preview's stays until the preview is
 * taken down: what holds it otherwise is a deploy that never finished.
 */
export const COPY_UNUSED_MS = {
  preview: 7 * DAY_MS,
  person: 7 * DAY_MS,
  agent: 2 * DAY_MS,
} as const

/** The pause between two looks at the project's branches, and at what the remote holds of them. */
export const BRANCH_PASS_MS = 60_000

export interface BranchWorkerOptions {
  /** Copies of production this worker makes or drops at once. Defaults to 2. */
  readonly concurrency?: number
}

/**
 * Looks after the project's branches next to production. It makes and drops their copies of
 * production (`BranchCopyWorker`), and every minute it drops those nobody uses, and those of a git
 * branch deleted from the remote. Several can run: a copy's job is one worker's at a time, and what
 * the look finds is written over the rows it read. `packages/core/src/branches/README.md` has the
 * lifecycle.
 */
export class BranchWorker extends Worker {
  private readonly branches: HostedBranchStorage
  private readonly copies: BranchCopyWorker
  /** Null without a repository: no branch then ends with its remote one. */
  private readonly mirror: BranchMirror | null

  get concurrency(): number {
    return this.copies.concurrency
  }

  /**
   * Why this host cannot branch its data, or null when it can: asked before a worker is made, so
   * `sixb serve worker` refuses before it changes anything.
   */
  static unmetRequirement(host: SixbHostView): string | null {
    const unavailable = branchesUnavailable(host)
    return unavailable ? `needs ${unavailable.message}` : null
  }

  constructor(
    private readonly host: SixbHostView,
    options: BranchWorkerOptions = {}
  ) {
    super()

    const unmet = BranchWorker.unmetRequirement(host)
    if (unmet) throw new Error(`[SixbBranchWorker] The branch worker ${unmet}.`)

    this.branches = host.storage.hostedBranches as HostedBranchStorage
    this.copies = new BranchCopyWorker(host, options.concurrency)
    this.mirror = host.source ? new BranchMirror(host, this.branches) : null
  }

  override async start(): Promise<void> {
    await this.copies.start()
    await super.start()
  }

  override async stop(): Promise<void> {
    await Promise.all([super.stop(), this.copies.stop()])
  }

  /** Rejects as soon as either half fails for good. */
  override async wait(): Promise<void> {
    await Promise.all([super.wait(), this.copies.wait()])
  }

  /** Waits for the copies under way, at most `timeoutMs`. */
  async drain(timeoutMs?: number): Promise<boolean> {
    const drained = await Promise.all([this.drainRunning(timeoutMs), this.copies.drain(timeoutMs)])
    return drained.every(Boolean)
  }

  protected async run(signal: AbortSignal): Promise<void> {
    const stopping = AbortSignal.any([signal, this.drainSignal])

    while (!stopping.aborted) {
      try {
        await this.lookAfterBranches(stopping)
      } catch (error) {
        console.error(
          "[SixbBranchWorker] Could not look after the project's branches; retrying.",
          error
        )
      }

      // After, never beside: a remote slow to answer only puts off the next look.
      await this.mirror?.check(stopping)
      await waitUnlessAborted(BRANCH_PASS_MS, stopping)
    }

    await this.mirror?.close()
  }

  private async lookAfterBranches(stopping: AbortSignal): Promise<void> {
    const { id: projectId } = this.host
    const now = new Date()
    const [branches, copies] = await Promise.all([
      this.branches.list({ projectId }),
      this.branches.listCopies({ projectId }),
    ])

    for (const branch of branches) {
      const own = copies.filter((copy) => copy.branch === branch.name)
      // Its last copy's drop deletes it: here, one whose worker stopped in between.
      if (own.length === 0) await this.branches.delete(branch)

      for (const copy of own) {
        if (stopping.aborted) return
        await this.lookAfterCopy(branch, copy, now)
      }
    }
  }

  /**
   * Has a copy nobody uses dropped, and one whose person may no longer copy production. One that
   * waits for a job none is left for, given up or from before copies had jobs, gets one.
   */
  private async lookAfterCopy(
    branch: HostedBranchRecord,
    copy: HostedBranchCopyRecord,
    now: Date
  ): Promise<void> {
    if (copyNeedsWork(copy)) {
      await requestBranchCopyWork(this.host.storage.jobs, copy, "failed")
      return
    }

    // A preview is the project's: it outlives the access of whoever deployed it last.
    const preview = copy.holder.kind === "preview"
    if (preview && branch.deployment) return

    const refused = !preview && (await copyRefusal(this.host, copy.requestedBy)) !== null
    if (!refused && !isUnused(copy, now)) return

    // One moved on meanwhile stays: whoever moved it uses it, or the next look finds it.
    await inBranchTransaction(this.host, (tx, branches) => dropBranchCopy(tx, branches, copy))
  }
}

/** Whether nothing ran on the copy for its time. */
function isUnused(copy: HostedBranchCopyRecord, now: Date): boolean {
  if (runtimeOnCopy(copy, now.getTime())) return false
  return now.getTime() - copy.lastUsedAt.getTime() > COPY_UNUSED_MS[copy.holder.kind]
}
