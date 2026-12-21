import { heapStats } from "bun:jsc"
import { afterEach, describe, expect, jest, test } from "bun:test"
import type { WorkWatch } from "../src/storage"
import { ClaimWorker } from "../src/workers/claim-worker"

afterEach(() => {
  jest.useRealTimers()
})

async function flush(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve))
}

/** Advances fake time a tenth of a second at a time, letting the worker act at each step. */
async function advance(ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += 100) {
    jest.advanceTimersByTime(100)
    await flush()
  }
}

/** How many `AbortSignal`s the heap holds after a full collection. */
function liveAbortSignals(): number {
  Bun.gc(true)
  return heapStats().objectTypeCounts.AbortSignal ?? 0
}

/** Resolves once `signal` aborts: a claim held until the worker stops. */
function untilAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
}

class TestClaimWorker extends ClaimWorker<string> {
  readonly abandoned: string[] = []

  constructor(
    private readonly claimNext: () => Promise<string | null>,
    private readonly holdItem: (item: string, signal: AbortSignal) => Promise<void>,
    concurrency?: number
  ) {
    super(concurrency)
  }

  protected claim(): Promise<string | null> {
    return this.claimNext()
  }

  protected hold(item: string, _claimedAt: number, signal: AbortSignal): Promise<void> {
    return this.holdItem(item, signal)
  }

  protected async abandon(item: string): Promise<void> {
    this.abandoned.push(item)
  }
}

/** A worker its storage wakes, which says when the next work it knows of is ready. */
class WatchingClaimWorker extends TestClaimWorker {
  looks = 0
  stopped = false
  nextReadyMs: WorkWatch["nextReadyMs"] = async () => null
  wakeUpNow: () => void = () => {}

  constructor() {
    super(
      async () => {
        this.looks += 1
        return null
      },
      async () => {}
    )
  }

  protected override watch(onReady: () => void): WorkWatch {
    this.wakeUpNow = onReady
    return {
      nextReadyMs: () => this.nextReadyMs(),
      stop: () => {
        this.stopped = true
      },
    }
  }

  /** Lets the second look after a start or a wake-up go by, a second on. */
  async settle(): Promise<void> {
    await flush()
    await advance(1_000)
    this.looks = 0
  }
}

describe("ClaimWorker", () => {
  // Reproduce: wait `IDLE_MS` in `claimLoop` whatever `watch` returned; the worker looks again every
  // second. Or drop the wake from `run`; it claims at its next look, five seconds on.
  test("a worker its storage wakes claims at once, and otherwise looks every five seconds", async () => {
    jest.useFakeTimers()
    const worker = new WatchingClaimWorker()
    await worker.start()
    await flush()
    expect(worker.looks).toBe(1)

    await worker.settle()
    await advance(4_900)
    expect(worker.looks).toBe(0)

    worker.wakeUpNow()
    await flush()
    expect(worker.looks).toBe(1)

    // Another worker's claim may have held what that look passed over: one more, a second later.
    await advance(1_000)
    expect(worker.looks).toBe(2)
    await advance(4_900)
    expect(worker.looks).toBe(2)
    await advance(100)
    expect(worker.looks).toBe(3)

    await worker.stop()
    expect(worker.stopped).toBe(true)
  })

  // Reproduce: return `longest` from `watchedIdleMs` without `readyMs`; a run whose worker was killed
  // is taken back up to five seconds after its lease ends.
  test("looks when the next work it knows of is ready, such as a lost worker's run", async () => {
    jest.useFakeTimers()
    const worker = new WatchingClaimWorker()
    await worker.start()
    await worker.settle()

    const leaseEnds = Date.now() + 7_300
    worker.nextReadyMs = async () => leaseEnds - Date.now()

    // The wait under way ends first, then the next one stops when the lease does.
    await advance(5_000)
    expect(worker.looks).toBe(1)
    await advance(2_200)
    expect(worker.looks).toBe(1)
    await advance(100)
    expect(worker.looks).toBe(2)

    await worker.stop()
  })

  // `setTimeout` fires at once past 2^31 - 1 ms, about 25 days. Reproduce: return `readyMs` from
  // `watchedIdleMs` without its longest wait; the worker looks without a pause.
  test("work that is ready further away than a timer counts leaves the worker idle", async () => {
    const worker = new WatchingClaimWorker()
    worker.nextReadyMs = async () => 365 * 24 * 60 * 60_000

    jest.useFakeTimers()
    await worker.start()
    await worker.settle()
    await advance(10_000)

    expect(worker.looks).toBe(2)
    await worker.stop()
  })

  // Work that may be ready already: a storage that hears no other process, or a run another claim
  // holds. Reproduce: wait `readyMs` as it is; the worker looks without a pause.
  test.each([
    ["may be ready already", async () => 0],
    ["is overdue", async () => -5_000],
    [
      "cannot be read",
      async () => {
        throw new Error("database restarting")
      },
    ],
  ])("looks every second while what is next %s", async (_what, nextReadyMs) => {
    jest.useFakeTimers()
    const worker = new WatchingClaimWorker()
    worker.nextReadyMs = nextReadyMs
    await worker.start()
    await worker.settle()

    await advance(3_000)
    expect(worker.looks).toBe(3)
    await worker.stop()
  })

  // Reproduce: race `asked` against `untilAborted(woken)` in `watchedIdleMs`; each look leaves a
  // listener on its signal, which keeps the signal alive: a thousand more.
  test("an idle worker that is never woken holds no more signals with each look", async () => {
    jest.useFakeTimers()
    const worker = new WatchingClaimWorker()
    worker.nextReadyMs = async () => 100
    await worker.start()
    await worker.settle()

    // The worker's own signals: none would mean the heap no longer counts them under this name.
    const before = liveAbortSignals()
    expect(before).toBeGreaterThan(0)

    await advance(100_000)
    expect(worker.looks).toBe(1_000)
    const after = liveAbortSignals()

    expect(after - before).toBeLessThan(100)
    await worker.stop()
  })

  test("a wake-up ends the wait for an answer that never comes", async () => {
    jest.useFakeTimers()
    const worker = new WatchingClaimWorker()
    worker.nextReadyMs = () => new Promise(() => {})
    await worker.start()
    await flush()

    worker.wakeUpNow()
    await flush()
    expect(worker.looks).toBe(2)

    await worker.stop()
  })

  // Reproduce: await `this.claim()` without `withinClaimTimeout`; the loop waits on the first claim
  // for good, never retries, and never stops.
  test("a claim that never settles counts as failed, so the loop recovers and stops", async () => {
    jest.useFakeTimers()
    let claims = 0
    const worker = new TestClaimWorker(
      () => {
        claims += 1
        return claims === 1 ? new Promise<never>(() => {}) : Promise.resolve(null)
      },
      async () => {}
    )

    await worker.start()
    await advance(62_000)

    expect(claims).toBeGreaterThan(1)
    await worker.stop()
  })

  // Reproduce: drop `abandonLate` from the claim loop; the turn a claim opened after its timeout
  // keeps its session, and its cancel subscription, for good.
  test("lets go of what a claim takes after its timeout, and holds none of it", async () => {
    jest.useFakeTimers()
    let answer: ((item: string) => void) | undefined
    const held: string[] = []
    let claims = 0
    const worker = new TestClaimWorker(
      () => {
        claims += 1
        return claims === 1
          ? new Promise<string>((resolve) => {
              answer = resolve
            })
          : Promise.resolve(null)
      },
      async (item) => {
        held.push(item)
      }
    )

    await worker.start()
    await advance(61_000)
    answer?.("late")
    await flush()

    expect(worker.abandoned).toEqual(["late"])
    expect(held).toEqual([])
    await worker.stop()
  })

  // Reproduce: await the claims held before the claim loop throws, as a `finally` over them in
  // `claimLoop` would; the free slot claims nothing until the long claim ends, here never.
  test("claims again after five failed claims, while a long claim is still held", async () => {
    jest.useFakeTimers()
    const ready = ["long"]
    const taken: string[] = []
    const ended: string[] = []
    let failuresLeft = 0

    const worker = new TestClaimWorker(
      async () => {
        if (failuresLeft > 0) {
          failuresLeft -= 1
          // The database is back once the fifth claim failed, with a run ready.
          if (failuresLeft === 0) ready.push("next")
          throw new Error("database restarting")
        }

        const item = ready.shift() ?? null
        if (item === "long") failuresLeft = 5
        if (item) taken.push(item)
        return item
      },
      async (item, signal) => {
        await untilAborted(signal)
        ended.push(item)
      },
      2
    )

    await worker.start()
    await advance(10_000)

    expect(taken).toEqual(["long", "next"])
    expect(ended).toEqual([])

    // Stopping waits for both claims, the one the first loop took included.
    await worker.stop()
    expect(ended.sort()).toEqual(["long", "next"])
  })

  // Reproduce: drop the `.catch` from `ClaimWorker.keep`; the failed hold rejects unhandled, and
  // nothing says why its claim went back.
  test("a claim that cannot be held frees its slot for the next one", async () => {
    const ready = ["broken", "fine"]
    const held: string[] = []
    const logged = jest.spyOn(console, "error").mockImplementation(() => {})

    const worker = new TestClaimWorker(
      async () => ready.shift() ?? null,
      async (item) => {
        if (item === "broken") throw new Error("no handler for it")
        held.push(item)
      },
      1
    )

    await worker.start()
    for (let turn = 0; turn < 5 && held.length === 0; turn += 1) await flush()
    await worker.stop()

    expect(held).toEqual(["fine"])
    expect(logged).toHaveBeenCalledTimes(1)
    logged.mockRestore()
  })
})
