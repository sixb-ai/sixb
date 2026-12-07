import { randomBytes } from "node:crypto"
import { pipelineRunSize } from "../pipelines/builders"
import type { SixbHostView } from "../runtime/host"
import { type BackoffPolicy, backoffDelay, waitUnlessAborted } from "../shared/backoff"
import type { ReadyCount } from "../storage/run-claim"
import { ClaimWake } from "./claim-loop"
import type { WorkerKind } from "./kind"
import type { RunningWorker, WorkerProvider, WorkerRequest } from "./provider"
import type { WorkerSize } from "./sizes"
import { Worker } from "./worker"

/** How often the orchestrator looks for waiting work, beside the wakes a kind sends. */
const LOOK_EVERY_MS = 2_000
/** Past a running worker's 1 s claim poll: work ready this long is work its workers left. */
const WAITED_MS = 2_000
/** A worker this young is still booting: it will claim, so another is not started for its work. */
const STARTING_MS = 10_000
/** A worker that fails while still starting backs its kind and size off. */
const FAILED_START_BACKOFF: BackoffPolicy = { initialMs: 1_000, maxMs: 60_000 }

export interface OnDemandWorkersOptions {
  readonly host: SixbHostView
  /** The kinds this project has work for. A kind without `ready` is never started. */
  readonly kinds: readonly WorkerKind[]
  readonly provider: WorkerProvider
  /** The `sixb` arguments that run a worker of this kind and size. */
  readonly args: (kind: string, size: WorkerSize) => readonly string[]
}

interface WaitingGroup extends ReadyCount {
  readonly kind: WorkerKind
}

/**
 * Starts workers for waiting work, in the orchestrator: each kind and size with work waiting, the
 * longest-waiting first, gets enough workers for its work, and each exits on its own once idle.
 * See `README.md` in this folder.
 */
export class OnDemandWorkers extends Worker {
  private readonly options: OnDemandWorkersOptions
  /** Kinds and sizes whose workers failed while starting, and when to try again. */
  private readonly failedStarts = new Map<
    string,
    { readonly count: number; readonly until: number }
  >()
  /** Workers asked to drain to make room, until they exit. */
  private readonly draining = new Set<string>()
  private failing = false

  constructor(options: OnDemandWorkersOptions) {
    super()
    this.options = options
  }

  protected async run(signal: AbortSignal): Promise<void> {
    const wake = new ClaimWake()
    const unsubscribes = await Promise.all(
      this.options.kinds.map((kind) => this.watch(kind, () => wake.wake()))
    )

    try {
      while (!signal.aborted) {
        // Taken before the look, so a wake during it starts the next look at once.
        const woken = wake.signal
        await this.lookSafely(signal)
        await waitUnlessAborted(LOOK_EVERY_MS, AbortSignal.any([signal, woken]))
      }
    } finally {
      for (const unsubscribe of unsubscribes) unsubscribe()
    }
  }

  /** Starts the workers waiting work needs now. */
  private async look(signal: AbortSignal): Promise<void> {
    const { provider } = this.options
    const now = Date.now()
    // A draining worker claims nothing more: it is no worker for the work waiting.
    const running = (await provider.running()).filter((worker) => !this.draining.has(worker.id))
    for (const worker of running) {
      // A worker that lived past its start ends its kind and size's back-off.
      if (now - worker.startedAt.getTime() >= STARTING_MS) {
        this.failedStarts.delete(key(worker.kind, worker.size))
      }
    }

    // A kind whose size found no room holds back its newer work, of every size: small pipelines
    // never pass a large one that waits for room. Other kinds go on.
    const blocked = new Set<string>()
    const groups = await this.waiting()

    for (const group of groups) {
      if (signal.aborted) return
      const { kind, size } = group
      if (blocked.has(kind.kind)) continue
      if ((this.failedStarts.get(key(kind.kind, size))?.until ?? 0) > now) continue

      const same = running.filter((worker) => worker.kind === kind.kind && worker.size === size)
      const starting = same.filter((worker) => now - worker.startedAt.getTime() < STARTING_MS)
      // With a worker past its start, work ready for less than its poll is work it may still
      // take. With none, nothing will: a cold start waits for nothing.
      const waiting = same.length > starting.length ? group.waited : group.count

      for (let wanted = Math.ceil(waiting / kind.slots) - starting.length; wanted > 0; wanted--) {
        const worker = await provider.start(this.request(kind.kind, size))
        if (!worker) {
          blocked.add(kind.kind)
          await this.makeRoom(group, groups, running)
          break
        }
        void worker.exited.then(
          (code) => this.noteExit(worker, code),
          () => {}
        )
      }
    }
  }

  /**
   * Drains, for work that found no room, the workers holding room it can have: those whose kind
   * and size has nothing waiting, which would only sit idle, and those of its own kind doing newer
   * work, which it holds back. Each finishes what it holds, and exits. A worker that is still
   * needed is left: other kinds' waiting work is never held back for it.
   */
  private async makeRoom(
    group: WaitingGroup,
    groups: readonly WaitingGroup[],
    running: readonly RunningWorker[]
  ): Promise<void> {
    const waiting = new Map(groups.map((other) => [key(other.kind.kind, other.size), other]))

    for (const worker of running) {
      const its = waiting.get(key(worker.kind, worker.size))
      const newer =
        worker.kind === group.kind.kind && its !== undefined && its.oldest > group.oldest
      if (its !== undefined && !newer) continue

      this.draining.add(worker.id)
      await this.options.provider.stop(worker.id)
    }
  }

  private async lookSafely(signal: AbortSignal): Promise<void> {
    try {
      await this.look(signal)
      if (this.failing) console.info("[SixbWorkers] Starting workers again.")
      this.failing = false
    } catch (error) {
      if (signal.aborted) return
      // Once per outage: the next look tries again.
      if (!this.failing) console.error("[SixbWorkers] Could not start workers; retrying.", error)
      this.failing = true
    }
  }

  /** Each kind and size with work waiting, the longest-waiting first. */
  private async waiting(): Promise<readonly WaitingGroup[]> {
    const { host, kinds } = this.options
    const counts = await Promise.all(
      kinds.map(async (kind) => {
        const ready = (await kind.ready?.(host, { waitedMs: WAITED_MS })) ?? []
        return ready.filter((group) => group.count > 0).map((group) => ({ ...group, kind }))
      })
    )

    return counts.flat().sort((left, right) => left.oldest.getTime() - right.oldest.getTime())
  }

  /**
   * Backs off a kind and size whose worker failed while it was starting: it could not run, so
   * starting another at once would fail too. A worker that ends on its own, even this soon after
   * starting (a run that filled it), is no failure.
   */
  private noteExit(worker: RunningWorker, code: number | null): void {
    if (this.draining.delete(worker.id)) return
    const lived = Date.now() - worker.startedAt.getTime()
    if (code === 0 || lived >= STARTING_MS) return

    const name = key(worker.kind, worker.size)
    const count = this.failedStarts.get(name)?.count ?? 0
    const delayMs = backoffDelay(count, FAILED_START_BACKOFF)
    this.failedStarts.set(name, { count: count + 1, until: Date.now() + delayMs })
    console.error(
      `[SixbWorkers] Worker '${worker.id}' (${worker.kind}, ${worker.size}) failed ` +
        `${seconds(lived)} after it started. Starting no ${worker.kind} worker of that size for ` +
        `${seconds(delayMs)}; its output above says why.`
    )
  }

  private request(kind: string, size: WorkerSize): WorkerRequest {
    return {
      id: `${kind}-${randomBytes(2).toString("hex")}`,
      kind,
      size,
      args: this.options.args(kind, size),
    }
  }

  private async watch(kind: WorkerKind, wake: () => void): Promise<() => void> {
    if (!kind.wakeOn) return () => {}
    try {
      return await kind.wakeOn(this.options.host, wake)
    } catch (error) {
      console.error(
        `[SixbWorkers] Could not watch for queued ${kind.kind} work; starting its workers at each look.`,
        error
      )
      return () => {}
    }
  }
}

/**
 * The sizes the project's syncs and pipelines ask for, with who asks; every other kind runs
 * `small`. The orchestrator asks its provider about each at start.
 */
export function sizesAskedFor(
  definitions: SixbHostView["definitions"]
): readonly { readonly size: WorkerSize; readonly owner: string }[] {
  return [
    ...definitions.syncs
      .list()
      .map((sync) => ({ size: sync.config.size, owner: `Sync '${sync.id}'` })),
    ...definitions.pipelines
      .list()
      .map((pipeline) => ({ size: pipelineRunSize(pipeline), owner: `Pipeline '${pipeline.id}'` })),
  ]
}

function key(kind: string, size: WorkerSize): string {
  return `${kind}\u0000${size}`
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`
}
