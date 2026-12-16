import { afterEach, describe, expect, jest, test } from "bun:test"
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

describe("ClaimWorker", () => {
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
