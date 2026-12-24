import { randomUUID } from "node:crypto"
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
import {
  BRANCH_LEASE_MS,
  BRANCH_TICK_MS,
  HeldBranch,
  type HeldBranchSettings,
  STOPPED,
} from "./held-branch"
import { BranchMirror } from "./mirror"

export { BRANCH_IDLE_MS, BRANCH_LEASE_MS, BRANCH_TICK_MS } from "./held-branch"

const DAY_MS = 24 * 60 * 60_000

/** A branch whose preview and copies nobody uses for this long is deleted, with all of them. */
export const BRANCH_UNUSED_MS = 14 * DAY_MS
/** A copy nobody runs for this long is deleted. A preview's lives as long as its branch. */
export const COPY_UNUSED_MS = { person: 7 * DAY_MS, agent: 2 * DAY_MS } as const
/** How often the worker looks at the project's copies: for one unused, or one left undone. */
export const BRANCH_COPIES_MS = 60_000
/** How often the worker reads the remote's heads, unless a branch waits for its first read. */
export const BRANCH_MIRROR_MS = 10_000

/** Branches one worker holds at once. */
const DEFAULT_CONCURRENCY = 4

export interface BranchWorkerOptions {
  /**
   * Branches whose sandbox this worker runs at once. Defaults to 4. It makes and drops copies of
   * production beside them, two at a time.
   */
  readonly concurrency?: number
  /** Production's app origin, which a branch's banner links back to. Without it, it links nowhere. */
  readonly appPublicOrigin?: string
  /**
   * The values production started with, read for each branch it starts: a branch runs the
   * project's code as production does, on its own copy of production's data.
   */
  readonly productionEnv: () => Promise<Readonly<Record<string, string>>>
}

/**
 * Looks after the project's branches next to production. It makes and drops their copies of
 * production (`BranchCopyWorker`). It runs the previews: once a started branch has its copy and its
 * remote has it, it opens its sandbox, starts its runtime, pulls what is pushed to it, and stops it
 * once nobody uses it. One read of the remote tells every branch what it holds. It deletes what is
 * no longer used. Several workers can run: the lease on a branch's row lets one hold it, and each
 * copy's job is one worker's at a time. `packages/core/src/branches/README.md` has the lifecycle.
 */
export class BranchWorker extends Worker {
  readonly concurrency: number
  private readonly owner = `branch-worker-${randomUUID()}`
  private readonly held = new Map<string, Promise<void>>()
  /** The revision each stopped branch was at when this worker last said it stopped. */
  private readonly settledAt = new Map<string, number>()
  private readonly branches: HostedBranchStorage
  private readonly settings: HeldBranchSettings
  private readonly copies: BranchCopyWorker
  /** Null without a repository: nothing then runs in a sandbox, or ends with its remote branch. */
  private readonly mirror: BranchMirror | null
  private mirroredAt = Number.NEGATIVE_INFINITY
  private mirroring: Promise<void> | undefined
  private copiesSeenAt = Number.NEGATIVE_INFINITY

  /**
   * Why this host cannot branch its data, or null when it can: asked before a worker is made, so
   * `sixb serve worker` refuses before it changes anything. What a branch's sandbox needs on top
   * is asked as one starts, and fails that branch's runtime, saying so.
   */
  static unmetRequirement(host: SixbHostView): string | null {
    const unavailable = branchesUnavailable(host)
    return unavailable ? `needs ${unavailable.message}` : null
  }

  constructor(
    private readonly host: SixbHostView,
    options: BranchWorkerOptions
  ) {
    super()

    const unmet = BranchWorker.unmetRequirement(host)
    if (unmet) throw new Error(`[SixbBranchWorker] The branch worker ${unmet}.`)

    this.branches = host.storage.hostedBranches as HostedBranchStorage
    this.copies = new BranchCopyWorker(host)
    this.concurrency = options.concurrency ?? DEFAULT_CONCURRENCY
    this.mirror = host.source ? new BranchMirror(host, this.branches) : null
    this.settings = {
      owner: this.owner,
      appPublicOrigin: options.appPublicOrigin,
      productionEnv: options.productionEnv,
    }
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

  /**
   * Waits for the branches this worker holds to be put back, and for the copies under way, at most
   * `timeoutMs`.
   */
  async drain(timeoutMs?: number): Promise<boolean> {
    const drained = await Promise.all([this.drainRunning(timeoutMs), this.copies.drain(timeoutMs)])
    return drained.every(Boolean)
  }

  protected async run(signal: AbortSignal): Promise<void> {
    let waiting = false
    while (!signal.aborted && !this.drainSignal.aborted) {
      // Beside the claims, never in their way: a slow remote holds up no running branch. A
      // branch just opened is read at the next tick.
      const due = Date.now() - this.mirroredAt >= (waiting ? BRANCH_TICK_MS : BRANCH_MIRROR_MS)
      if (this.mirror && !this.mirroring && due) this.readRemote(this.mirror, signal)

      try {
        waiting = await this.claim(signal)
      } catch (error) {
        console.error(
          "[SixbBranchWorker] Could not look after the project's branches; retrying.",
          error
        )
      }
      await waitUnlessAborted(BRANCH_TICK_MS, this.drainSignal)
    }

    await Promise.allSettled([...this.held.values(), this.mirroring])
    await this.mirror?.close()
  }

  private readRemote(mirror: BranchMirror, signal: AbortSignal): void {
    this.mirroredAt = Date.now()
    this.mirroring = mirror
      .check(signal)
      .catch((error: unknown) => {
        // A stopping worker kills its git: nothing went wrong.
        if (signal.aborted || this.drainSignal.aborted) return
        console.error(
          "[SixbBranchWorker] Could not read the project's repository; retrying.",
          error
        )
      })
      .finally(() => {
        this.mirroring = undefined
      })
  }

  /** Claims what it can; returns whether a started branch still waits for the remote's word. */
  private async claim(signal: AbortSignal): Promise<boolean> {
    const { id: projectId } = this.host
    const now = new Date()
    let waiting = false

    const [branches, copies] = await Promise.all([
      this.branches.list({ projectId }),
      this.branches.listCopies({ projectId }),
    ])
    if (now.getTime() - this.copiesSeenAt >= BRANCH_COPIES_MS) {
      await this.lookAfterCopies(copies, now)
      this.copiesSeenAt = now.getTime()
    }

    for (const branch of branches) {
      // A worker that began stopping claims nothing more: what it let go is the next worker's.
      if (signal.aborted || this.drainSignal.aborted) return waiting

      const lapsed =
        branch.owner === null || (branch.leaseExpiresAt?.getTime() ?? 0) < now.getTime()
      if (!lapsed || this.held.has(branch.name)) continue

      const own = copies.filter((copy) => copy.branch === branch.name)
      const work = workOf(branch, own)
      if (work === "drop") await this.drop(branch, own)
      if (work === "settle") await this.settleStopped(branch, own, now)
      // Not before the remote has the branch: its read says whether it does.
      if (work === "remote") waiting = true
      if (work !== "hold" || this.held.size >= this.concurrency) continue

      const claimed = await this.branches.update(
        { projectId, name: branch.name, revision: branch.revision, at: now },
        { owner: this.owner, leaseExpiresAt: new Date(now.getTime() + BRANCH_LEASE_MS) }
      )
      if (!claimed) continue

      // A drain puts the branch back at once, as a stop does: the next worker opens it.
      const stopping = AbortSignal.any([signal, this.drainSignal])
      this.hold(branch.name, new HeldBranch(this.host, this.settings, claimed, stopping).life())
    }
    return waiting
  }

  /**
   * Has the copies nobody uses dropped, and those of a person who may no longer copy production.
   * One that waits for a job none is left for, given up or from before copies had jobs, gets one.
   */
  private async lookAfterCopies(
    copies: readonly HostedBranchCopyRecord[],
    now: Date
  ): Promise<void> {
    for (const copy of copies) {
      if (copyNeedsWork(copy)) {
        await requestBranchCopyWork(this.host.storage.jobs, copy, "failed")
        continue
      }
      if (copy.holder.kind === "preview") continue

      if (isUnused(copy, now) || (await copyRefusal(this.host, copy.requestedBy))) {
        await this.dropCopy(copy)
      }
    }
  }

  /** One moved on meanwhile stays: whoever moved it uses it, or the next look finds it. */
  private async dropCopy(copy: HostedBranchCopyRecord): Promise<void> {
    await inBranchTransaction(this.host, (tx, branches) => dropBranchCopy(tx, branches, copy))
  }

  /** Drops a deleted branch's copies, then its row once none is left. */
  private async drop(
    branch: HostedBranchRecord,
    copies: readonly HostedBranchCopyRecord[]
  ): Promise<void> {
    for (const copy of copies) {
      if (copy.wanted !== "deleted") await this.dropCopy(copy)
    }
    if (copies.length === 0) {
      await this.branches.delete({ projectId: this.host.id, name: branch.name })
    }
  }

  /**
   * A branch whose sandbox has nothing to run. It is deleted once its last copy is gone, or once
   * nobody used it for 14 days, unless its preview is deployed, through its revision, so a branch someone just used stays.
   * Otherwise the row says it stopped, once per revision: a worker that died holding it left it
   * saying it runs. A failed one keeps saying why.
   */
  private async settleStopped(
    branch: HostedBranchRecord,
    copies: readonly HostedBranchCopyRecord[],
    now: Date
  ): Promise<void> {
    const ref = { projectId: this.host.id, name: branch.name, revision: branch.revision, at: now }
    const used = [branch.lastSeenAt, ...copies.map((copy) => copy.lastUsedAt)]
    // A deployed preview serves until it is taken down, whether or not anyone opens it.
    const unused =
      !branch.deployment && used.every((at) => now.getTime() - at.getTime() > BRANCH_UNUSED_MS)

    // Without a copy it never had a preview: its row alone is left, and stays if one was just asked.
    if (copies.length === 0) {
      await this.branches.delete({ projectId: this.host.id, name: branch.name })
      return
    }
    if (unused) {
      await this.branches.update(ref, { wanted: "deleted" })
      return
    }

    if (this.settledAt.get(branch.name) === branch.revision) return

    const settled = await this.branches.update(ref, {
      ...STOPPED,
      ...(branch.state === "failed" ? { state: "failed" } : {}),
    })
    if (settled) this.settledAt.set(branch.name, settled.revision)
  }

  private hold(name: string, work: Promise<void>): void {
    this.held.set(name, work)
    void work.finally(() => this.held.delete(name))
  }
}

/**
 * What a branch nobody holds needs of a worker: a hold, to run its sandbox or to delete it; its
 * copies and its row dropped; the remote's word, before its sandbox can clone it; or only a word on
 * its row.
 */
function workOf(
  branch: HostedBranchRecord,
  copies: readonly HostedBranchCopyRecord[]
): "hold" | "drop" | "remote" | "settle" {
  if (branch.wanted === "deleted") return branch.sandbox === null ? "drop" : "hold"

  // Its sandbox has nothing to run before its copy is made, or once that failed.
  const copy = copies.find(({ holder }) => holder.kind === "preview")
  if (branch.wanted !== "running" || !copy?.takenAt || copy.wanted === "deleted") return "settle"
  return branch.remoteCommit === null ? "remote" : "hold"
}

/** Whether a person's or an agent's copy ran nothing for its time. */
function isUnused(copy: HostedBranchCopyRecord, now: Date): boolean {
  if (copy.holder.kind === "preview" || runtimeOnCopy(copy, now.getTime())) return false
  return now.getTime() - copy.lastUsedAt.getTime() > COPY_UNUSED_MS[copy.holder.kind]
}
