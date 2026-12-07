import { randomUUID } from "node:crypto"
import type { SixbHostView } from "@sixb/core"
import {
  branchesUnavailable,
  copyWanted,
  liveAttachment,
  revokedAttachment,
} from "@sixb/core/internal/branches"
import { Worker, type WorkerRunEnd, waitUnlessAborted } from "@sixb/core/internal/workers"
import type { HostedBranchRecord, HostedBranchStorage } from "@sixb/core/storage"
import {
  BRANCH_LEASE_MS,
  BRANCH_TICK_MS,
  HeldBranch,
  type HeldBranchSettings,
  STOPPED,
} from "./held-branch"
import { BranchMirror } from "./mirror"

export { BRANCH_IDLE_MS, BRANCH_LEASE_MS, BRANCH_TICK_MS } from "./held-branch"

/** A branch nobody uses for this long is deleted: its sandbox and its data. */
export const BRANCH_UNUSED_MS = 14 * 24 * 60 * 60_000
/** How often the worker reads the remote's heads, unless a branch waits for its first read. */
export const BRANCH_MIRROR_MS = 10_000

/** Branches one worker holds at once. */
const DEFAULT_CONCURRENCY = 4

export interface BranchWorkerOptions {
  /**
   * Branches this worker holds at once, to copy their data or run their sandbox. Defaults to 4. A
   * branch a computer runs is held beyond it: its sandbox runs nothing meanwhile.
   */
  readonly concurrency?: number
  /** Production's app origin, which a branch's banner links back to. Without it, it links nowhere. */
  readonly appPublicOrigin?: string
  /**
   * The values production started with, read for each branch it starts: a branch runs the
   * project's code as production does, on its own copy of production's data.
   */
  readonly productionEnv: () => Promise<Readonly<Record<string, string>>>
  /**
   * Once the project has had no branch for this long, the worker is done, as one the orchestrator
   * started is. Without it, it runs until stopped.
   */
  readonly idleExitMs?: number
}

/**
 * Looks after the project's branches next to production: claims a branch nobody holds, copies
 * production's data for it, and, once it is started and its remote has it, opens its sandbox,
 * starts its runtime, pulls what is pushed to it, and stops it once nobody uses it. One read of
 * the remote tells every branch what it holds. It deletes everything of a deleted branch, and of
 * one nobody used for 14 days. Several workers can run: the lease on a branch's row lets one hold
 * it. `packages/core/src/branches/README.md` has the lifecycle.
 */
export class BranchWorker extends Worker {
  readonly concurrency: number
  private readonly owner = `branch-worker-${randomUUID()}`
  private readonly held = new Map<string, Promise<void>>()
  /** The revision each stopped branch was at when this worker last said it stopped. */
  private readonly settledAt = new Map<string, number>()
  private readonly branches: HostedBranchStorage
  private readonly settings: HeldBranchSettings
  /** Null without a repository: nothing then runs in a sandbox, or ends with its remote branch. */
  private readonly mirror: BranchMirror | null
  private mirroredAt = Number.NEGATIVE_INFINITY
  private mirroring: Promise<void> | undefined
  private readonly idleExitMs: number | undefined

  /**
   * Why this host cannot branch its data, or null when it can: asked before a worker is made, so
   * `sixb worker` refuses before it changes anything. What a branch's sandbox needs on top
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
    this.concurrency = options.concurrency ?? DEFAULT_CONCURRENCY
    this.idleExitMs = options.idleExitMs
    this.mirror = host.source ? new BranchMirror(host, this.branches) : null
    this.settings = {
      owner: this.owner,
      appPublicOrigin: options.appPublicOrigin,
      productionEnv: options.productionEnv,
    }
  }

  /** Waits for the branches this worker holds to be put back, at most `timeoutMs`. */
  drain(timeoutMs?: number): Promise<boolean> {
    return this.drainRunning(timeoutMs)
  }

  protected async run(signal: AbortSignal): Promise<WorkerRunEnd> {
    let waiting = false
    // Since when the project has had no branch: none to hold, none to read the remote for.
    let noneSince = Date.now()
    let idle = false
    while (!signal.aborted && !this.drainSignal.aborted) {
      // Beside the claims, never in their way: a slow remote holds up no running branch. A
      // branch just opened is read at the next tick.
      const due = Date.now() - this.mirroredAt >= (waiting ? BRANCH_TICK_MS : BRANCH_MIRROR_MS)
      if (this.mirror && !this.mirroring && due) this.readRemote(this.mirror, signal)

      try {
        const look = await this.claim(signal)
        waiting = look.waiting
        if (look.branches > 0 || this.held.size > 0) noneSince = Date.now()
      } catch (error) {
        // Branches it cannot read may be there.
        noneSince = Date.now()
        console.error(
          "[SixbBranchWorker] Could not look after the project's branches; retrying.",
          error
        )
      }
      if (this.idleExitMs !== undefined && Date.now() - noneSince >= this.idleExitMs) {
        idle = true
        break
      }
      await waitUnlessAborted(BRANCH_TICK_MS, this.drainSignal)
    }

    await Promise.allSettled([...this.held.values(), this.mirroring])
    await this.mirror?.close()
    return idle ? "finished" : undefined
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

  /**
   * Claims what it can; returns how many branches the project has, and whether a started one still
   * waits for the remote's word.
   */
  private async claim(
    signal: AbortSignal
  ): Promise<{ readonly branches: number; readonly waiting: boolean }> {
    const now = new Date()
    let waiting = false

    // A computer running a branch runs it on the computer, not in its sandbox: it is taken first,
    // and even when this worker is full, so its sandbox runs it again once the computer is done.
    const rows = await this.branches.list({ projectId: this.host.id })
    const attached = (branch: HostedBranchRecord) =>
      branch.wanted === "running" && liveAttachment(branch, now.getTime()) !== null
    const ordered = [...rows.filter(attached), ...rows.filter((branch) => !attached(branch))]

    for (const branch of ordered) {
      // A worker that began stopping claims nothing more: what it let go is the next worker's.
      if (signal.aborted || this.drainSignal.aborted) break
      if (this.held.has(branch.name)) continue
      if (this.held.size >= this.concurrency && !attached(branch)) continue

      const lapsed =
        branch.owner === null || (branch.leaseExpiresAt?.getTime() ?? 0) < now.getTime()
      if (!lapsed) continue

      const work = workOf(branch, now)
      if (work === "settle") {
        await this.settleStopped(branch, now)
        continue
      }
      // Not before the remote has the branch: its read says whether it does.
      if (work === "remote") {
        waiting = true
        continue
      }

      const claimed = await this.branches.update(
        { projectId: this.host.id, name: branch.name, revision: branch.revision, at: now },
        { owner: this.owner, leaseExpiresAt: new Date(now.getTime() + BRANCH_LEASE_MS) }
      )
      if (!claimed) continue

      // A drain puts the branch back at once, as a stop does: the next worker opens it.
      const stopping = AbortSignal.any([signal, this.drainSignal])
      this.hold(branch.name, new HeldBranch(this.host, this.settings, claimed, stopping).life())
    }
    return { branches: rows.length, waiting }
  }

  /**
   * A branch nobody holds with nothing to copy and nothing to run: stopped, or its copy failed.
   * Once nobody used it for 14 days it is deleted, through its revision, so a branch someone just
   * used stays: the next claim drops its sandbox and its data. Otherwise the row says it stopped, once per revision: a worker that
   * died holding it left it saying it runs. A failed one keeps saying why.
   */
  private async settleStopped(branch: HostedBranchRecord, now: Date): Promise<void> {
    const ref = { projectId: this.host.id, name: branch.name, revision: branch.revision, at: now }
    const unused = now.getTime() - branch.lastSeenAt.getTime() > BRANCH_UNUSED_MS

    // A machine still running on its data uses it.
    if (unused && !onItsData(branch, now)) {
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
 * What a branch nobody holds needs of a worker: a hold (to delete it, copy its data, or run its
 * sandbox), the remote's word before its sandbox can clone it, or only a word on its row.
 */
function workOf(branch: HostedBranchRecord, now: Date): "hold" | "remote" | "settle" {
  if (branch.wanted === "deleted") return "hold"
  // A machine on its data holds a new copy back: it is taken once the machine is done.
  if (copyWanted(branch) && !onItsData(branch, now)) return "hold"

  // A copy that failed leaves its sandbox nothing to run until someone asks for another.
  if (branch.wanted !== "running" || branch.copyError !== null) return "settle"
  return branch.remoteCommit === null ? "remote" : "hold"
}

/** Whether a machine runs on the branch's data: its lease, or one revoked it hasn't learned of. */
function onItsData(branch: HostedBranchRecord, now: Date): boolean {
  const at = now.getTime()
  return liveAttachment(branch, at) !== null || revokedAttachment(branch, at) !== null
}
