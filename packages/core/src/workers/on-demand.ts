import { randomBytes } from "node:crypto"
import { pipelineRunSize } from "../pipelines/builders"
import type { SixbHostView } from "../runtime/host"
import { type BackoffPolicy, backoffDelay, waitUnlessAborted } from "../shared/backoff"
import type { ReadyCount } from "../storage/run-claim"
import { ClaimWake } from "./claim-loop"
import type { WorkerKind } from "./kind"
import type { RunningWorker, StartedWorker, WorkerProvider, WorkerRequest } from "./provider"
import type { WorkerSize } from "./sizes"
import { Worker } from "./worker"

/** How often the orchestrator looks for waiting work, beside the wakes a kind sends. */
const LOOK_EVERY_MS = 2_000
/** Past a running worker's 1 s claim poll: work ready this long is work its workers left. */
const WAITED_MS = 2_000
/** A worker this young is still booting: it will claim, so another is not started for its work. */
const STARTING_MS = 10_000
/**
 * Work that has found no room for this long goes first: newer work of every kind waits, and the
 * workers doing it are retired, until it starts.
 */
const STARVED_MS = 60_000
/** A worker that fails while still starting backs its kind and size off. */
const FAILED_START_BACKOFF: BackoffPolicy = { initialMs: 1_000, maxMs: 60_000 }

interface OnDemandWorkersOptions {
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
  /** Kinds and sizes whose work found no room, and since when. */
  private readonly noRoomSince = new Map<string, number>()
  /** Workers retired to make room, until they exit. */
  private readonly retiring = new Set<string>()
  /** Sizes the provider said it can never run, said once each. */
  private readonly neverRun = new Set<WorkerSize>()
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

  /**
   * Starts the workers waiting work needs now. Resolves to what kept it from counting a kind's
   * work, after starting workers for the rest.
   */
  private async look(signal: AbortSignal): Promise<unknown> {
    const now = Date.now()
    // A retiring worker claims nothing more: it is no worker for the work waiting.
    let running = (await untilAborted(this.options.provider.running(), signal)).filter(
      (worker) => !this.retiring.has(worker.id)
    )
    for (const worker of running) {
      // A worker that lived past its start ends its kind and size's back-off.
      if (!isStarting(worker, now)) {
        this.failedStarts.delete(key(worker.kind, worker.size))
      }
    }

    // A count the database never answers must not hold up the orchestrator's stop.
    const { groups, uncounted, problem } = await untilAborted(this.waiting(), signal)
    const waitingNow = new Set(groups.map((group) => key(group.kind.kind, group.size)))
    for (const name of this.noRoomSince.keys()) {
      if (!waitingNow.has(name)) this.noRoomSince.delete(name)
    }

    // A kind whose size found no room holds back its newer work, of every size: small pipelines
    // never pass a large one that waits for room. Other kinds go on, until it has waited long.
    const blocked = new Set<string>()

    for (const group of groups) {
      if (signal.aborted) return problem
      const { kind, size } = group
      const name = key(kind.kind, size)
      if (blocked.has(kind.kind) || this.cannotRun(size)) continue
      if ((this.failedStarts.get(name)?.until ?? 0) > now) continue

      const same = running.filter((worker) => worker.kind === kind.kind && worker.size === size)
      // A young worker started before this work was ready was started for older work, which it
      // took: it polls as any running worker does. One started since will take this work.
      const starting = same.filter(
        (worker) => isStarting(worker, now) && worker.startedAt >= group.oldest
      )
      // With a worker polling, work ready for less than its poll is work it may still take. With
      // none, nothing will: a cold start waits for nothing.
      const waiting = same.length > starting.length ? group.waited : group.count
      // A worker holding a retry claims nothing else beside it, so each retry needs its own.
      const retries = Math.min(group.retries, waiting)
      let wanted = retries + Math.ceil((waiting - retries) / kind.slots) - starting.length
      if (wanted <= 0) this.noRoomSince.delete(name)

      for (; wanted > 0; wanted--) {
        const worker = await this.startWorker(kind.kind, size)
        if (worker === undefined) break
        if (worker) {
          this.noRoomSince.delete(name)
          continue
        }

        const since = this.noRoomSince.get(name) ?? now
        this.noRoomSince.set(name, since)
        const starved = now - since >= STARVED_MS
        await this.makeRoom({ group, groups, uncounted, running, starved, now })
        running = running.filter((other) => !this.retiring.has(other.id))
        // Every group after it is newer, and waits for it.
        if (starved) return problem
        blocked.add(kind.kind)
        break
      }
    }
    return problem
  }

  /**
   * Retires, for work that found no room, the workers holding room it can have: those past their
   * start whose kind and size has nothing waiting, which would only sit idle, and those of its own
   * kind doing newer work, which it holds back. Once it has `starved`, those doing newer work of
   * every kind too. Each finishes what it holds, however long, and exits. A kind whose work could
   * not be counted is left alone: nothing says it has none.
   */
  private async makeRoom(input: {
    readonly group: WaitingGroup
    readonly groups: readonly WaitingGroup[]
    readonly uncounted: ReadonlySet<string>
    readonly running: readonly RunningWorker[]
    readonly starved: boolean
    readonly now: number
  }): Promise<void> {
    const { group, uncounted, starved, now } = input
    const waiting = new Map(input.groups.map((other) => [key(other.kind.kind, other.size), other]))

    for (const worker of input.running) {
      if (uncounted.has(worker.kind)) continue
      const its = waiting.get(key(worker.kind, worker.size))
      const newer =
        its !== undefined &&
        its.oldest > group.oldest &&
        (starved || worker.kind === group.kind.kind)
      const idle = its === undefined && !isStarting(worker, now)
      if (!newer && !idle) continue

      this.retiring.add(worker.id)
      await this.options.provider.retire(worker.id)
    }
  }

  private async lookSafely(signal: AbortSignal): Promise<void> {
    let problem: unknown
    try {
      problem = await this.look(signal)
    } catch (error) {
      if (signal.aborted) return
      problem = error
    }

    if (problem === undefined) {
      if (this.failing) console.info("[SixbWorkers] Starting workers again.")
      this.failing = false
      return
    }
    // Once per outage: the next look tries again.
    if (!this.failing) console.error("[SixbWorkers] Could not start workers; retrying.", problem)
    this.failing = true
  }

  /**
   * Each kind and size with work waiting, the longest-waiting first, and the first error that
   * kept a kind's from being counted: the others still start.
   */
  private async waiting(): Promise<{
    readonly groups: readonly WaitingGroup[]
    /** The kinds whose work could not be counted. */
    readonly uncounted: ReadonlySet<string>
    readonly problem: unknown
  }> {
    const { host, kinds } = this.options
    const counts = await Promise.allSettled(
      kinds.map(async (kind) => {
        const ready = (await kind.ready?.(host, { waitedMs: WAITED_MS })) ?? []
        return ready.filter((group) => group.count > 0).map((group) => ({ ...group, kind }))
      })
    )

    const failed = counts.find((count) => count.status === "rejected")
    return {
      groups: counts
        .flatMap((count) => (count.status === "fulfilled" ? count.value : []))
        .sort((left, right) => left.oldest.getTime() - right.oldest.getTime()),
      uncounted: new Set(
        kinds.filter((_, index) => counts[index]?.status === "rejected").map((kind) => kind.kind)
      ),
      problem: failed?.reason,
    }
  }

  /**
   * Starts one worker: null when there is no room for it, undefined when the provider could not
   * try, which backs its kind and size off as a failed start does.
   */
  private async startWorker(
    kind: string,
    size: WorkerSize
  ): Promise<StartedWorker | null | undefined> {
    try {
      const worker = await this.options.provider.start(this.request(kind, size))
      void worker?.exited.then(
        (code) => this.noteExit(worker, code),
        () => {}
      )
      return worker
    } catch (error) {
      const delayMs = this.backOff(kind, size)
      console.error(
        `[SixbWorkers] Could not start a ${kind} worker (${size}). Starting none of that size ` +
          `for ${seconds(delayMs)}.`,
        error
      )
      return undefined
    }
  }

  /** Whether the provider can never run `size`, said once: its work waits for good. */
  private cannotRun(size: WorkerSize): boolean {
    const reason = this.options.provider.cannotRun(size)
    if (reason === null) return false
    if (!this.neverRun.has(size)) {
      this.neverRun.add(size)
      console.error(
        `[SixbWorkers] Work of size ${size} waits, and no worker starts for it: ${reason}`
      )
    }
    return true
  }

  /**
   * Backs off a kind and size whose worker failed while it was starting: it could not run, so
   * starting another at once would fail too. A worker that ends on its own, even this soon after
   * starting (a run that filled it), is no failure.
   */
  private noteExit(worker: RunningWorker, code: number | null): void {
    if (this.retiring.delete(worker.id)) return
    const lived = Date.now() - worker.startedAt.getTime()
    if (code === 0 || lived >= STARTING_MS) return

    const delayMs = this.backOff(worker.kind, worker.size)
    console.error(
      `[SixbWorkers] Worker '${worker.id}' (${worker.kind}, ${worker.size}) failed ` +
        `${seconds(lived)} after it started. Starting no ${worker.kind} worker of that size for ` +
        `${seconds(delayMs)}; its output above says why.`
    )
  }

  /**
   * Backs a kind and size off, doubling each time; returns for how long. Workers that fail together
   * double it once.
   */
  private backOff(kind: string, size: WorkerSize): number {
    const name = key(kind, size)
    const backingOff = this.failedStarts.get(name)
    if (backingOff && backingOff.until > Date.now()) return backingOff.until - Date.now()
    const count = backingOff?.count ?? 0
    const delayMs = backoffDelay(count, FAILED_START_BACKOFF)
    this.failedStarts.set(name, { count: count + 1, until: Date.now() + delayMs })
    return delayMs
  }

  private request(kind: string, size: WorkerSize): WorkerRequest {
    return {
      id: `${kind}-${randomBytes(4).toString("hex")}`,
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

/** A worker this young is still booting, and has not claimed yet. */
function isStarting(worker: RunningWorker, now: number): boolean {
  return now - worker.startedAt.getTime() < STARTING_MS
}

/** `promise`, or a rejection once `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener("abort", abort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
  })
}

function key(kind: string, size: WorkerSize): string {
  return `${kind}\u0000${size}`
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`
}
