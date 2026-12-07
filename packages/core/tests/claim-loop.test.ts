import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import {
  type ClaimFilter,
  type ClaimLoopEnd,
  claimLoop,
  holdClaim,
  type WorkerBudget,
  WorkerOutOfMemoryError,
} from "../src/workers"

const MB = 1024 ** 2

afterEach(() => {
  jest.useRealTimers()
})

/** `setImmediate` stays real under Bun's fake timers, so this drains every pending microtask. */
async function flush(turns = 10): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

interface Item {
  readonly id: string
  readonly attempt: number
}

/** A claim loop over a list of ready items, each held until the test ends it. */
function startLoop(options: { slots: number; ready: Item[]; budget?: WorkerBudget }) {
  const stop = new AbortController()
  const filters: ClaimFilter[] = []
  const held = new Map<string, { signal: AbortSignal; end(): void }>()

  const ended: Promise<ClaimLoopEnd> = claimLoop<Item>({
    slots: options.slots,
    signal: stop.signal,
    claiming: stop.signal,
    what: "an item",
    ...(options.budget ? { budget: options.budget } : {}),
    claim: async (filter) => {
      filters.push(filter)
      const index = options.ready.findIndex((item) => !filter.firstTryOnly || item.attempt === 1)
      return index === -1 ? null : (options.ready.splice(index, 1)[0] ?? null)
    },
    attempt: (item) => item.attempt,
    hold: (item, _claimedAt, signal) =>
      new Promise<void>((resolve) => {
        held.set(item.id, {
          signal,
          end: () => {
            held.delete(item.id)
            resolve()
          },
        })
        signal.addEventListener("abort", () => held.get(item.id)?.end(), { once: true })
      }),
  })

  return { stop, filters, held, ended }
}

function budget(rss: { value: number }): WorkerBudget {
  return { size: "medium", memoryBytes: 1_000 * MB, rss: () => rss.value, idleExitMs: 30_000 }
}

describe("claimLoop", () => {
  // Pass `{}` as the filter with a budget to watch a worker take another size's run, or a retry
  // beside the work it holds.
  test("with a budget, it claims its size, and first tries only while it holds anything", async () => {
    jest.useFakeTimers()
    const loop = startLoop({
      slots: 2,
      ready: [{ id: "a", attempt: 1 }],
      budget: budget({ value: 100 * MB }),
    })
    await flush()

    expect(loop.filters.slice(0, 2)).toEqual([
      { size: "medium", firstTryOnly: false },
      { size: "medium", firstTryOnly: true },
    ])

    loop.stop.abort()
    expect(await loop.ended).toBe("stopped")
  })

  // Drop the budget check from the filter to watch `sixb dev` leave retries waiting.
  test("without a budget, it claims anything", async () => {
    jest.useFakeTimers()
    const loop = startLoop({ slots: 2, ready: [{ id: "a", attempt: 1 }] })
    await flush()

    expect(loop.filters.slice(0, 2)).toEqual([{}, {}])

    loop.stop.abort()
    expect(await loop.ended).toBe("stopped")
  })

  // Reset `idleSince` only at the start to watch a worker exit 30 s after it began, mid-burst; drop
  // the budget check to watch `sixb dev` exit.
  test("with a budget, it ends idle once it held nothing and found nothing for its idle time", async () => {
    jest.useFakeTimers()
    const ready: Item[] = []
    const loop = startLoop({ slots: 2, ready, budget: budget({ value: 100 * MB }) })
    let end: ClaimLoopEnd | undefined
    void loop.ended.then((value) => {
      end = value
    })

    jest.advanceTimersByTime(20_000)
    await flush()
    ready.push({ id: "a", attempt: 1 })
    jest.advanceTimersByTime(1_000)
    await flush()
    expect([...loop.held.keys()]).toEqual(["a"])

    // Held past the first 30 s, then let go: the idle time starts over.
    jest.advanceTimersByTime(20_000)
    await flush()
    loop.held.get("a")?.end()
    await flush()
    for (let second = 0; second < 29; second += 1) {
      jest.advanceTimersByTime(1_000)
      await flush()
    }
    expect(end).toBeUndefined()

    for (let second = 0; second < 2; second += 1) {
      jest.advanceTimersByTime(1_000)
      await flush()
    }
    expect(end).toBe("idle")
  })

  // Reproduce: await `input.claim` without `withinClaimTimeout`; the loop waits on the first claim
  // for good, and never ends idle or stops.
  test("a claim that never settles counts as failed, so the worker still ends idle", async () => {
    jest.useFakeTimers()
    const stop = new AbortController()
    let claims = 0
    let end: ClaimLoopEnd | undefined
    void claimLoop<Item>({
      slots: 1,
      signal: stop.signal,
      claiming: stop.signal,
      what: "an item",
      budget: budget({ value: 100 * MB }),
      claim: () => {
        claims += 1
        return claims === 1 ? new Promise<never>(() => {}) : Promise.resolve(null)
      },
      attempt: (item) => item.attempt,
      hold: async () => {},
    }).then((value) => {
      end = value
    })

    for (let second = 0; second < 61; second += 1) {
      jest.advanceTimersByTime(1_000)
      await flush()
    }
    expect(claims).toBeGreaterThan(1)
    expect(end).toBe("idle")
  })

  test("without a budget, it never ends idle", async () => {
    jest.useFakeTimers()
    const loop = startLoop({ slots: 1, ready: [] })
    for (let second = 0; second < 40; second += 1) {
      jest.advanceTimersByTime(1_000)
      await flush()
    }

    loop.stop.abort()
    expect(await loop.ended).toBe("stopped")
  })

  // Drop `retriesHeld` from the wait to watch a first try join a retry in its worker.
  test("while it holds a retry, it claims nothing else", async () => {
    jest.useFakeTimers()
    const loop = startLoop({
      slots: 4,
      ready: [
        { id: "retry", attempt: 2 },
        { id: "first", attempt: 1 },
      ],
      budget: budget({ value: 100 * MB }),
    })
    await flush()

    expect([...loop.held.keys()]).toEqual(["retry"])
    expect(loop.filters).toHaveLength(1)

    loop.held.get("retry")?.end()
    await flush()
    expect([...loop.held.keys()]).toEqual(["first"])

    loop.stop.abort()
    expect(await loop.ended).toBe("stopped")
  })

  // Compare against all of its memory instead of 60% to watch a worker fill up before it stops
  // claiming.
  test.each([
    [590, 3],
    [610, 1],
  ])("at %i MB of 1000, it holds %i of 3 ready", async (rssMb, holds) => {
    jest.useFakeTimers()
    const warned = spyOn(console, "warn").mockImplementation(() => {})
    const ready = [1, 2, 3].map((n) => ({ id: `item-${n}`, attempt: 1 }))

    try {
      const loop = startLoop({ slots: 4, ready, budget: budget({ value: rssMb * MB }) })
      await flush()

      expect(loop.held.size).toBe(holds)
      loop.stop.abort()
      expect(await loop.ended).toBe("stopped")
    } finally {
      warned.mockRestore()
    }
  })

  // Let a worker that starts full end recycled at once to watch it exit, restart and exit again with
  // nothing done.
  test("a worker that starts past 60% of its memory runs one thing, then is recycled", async () => {
    jest.useFakeTimers()
    const warned = spyOn(console, "warn").mockImplementation(() => {})

    try {
      const loop = startLoop({
        slots: 2,
        ready: [
          { id: "a", attempt: 1 },
          { id: "b", attempt: 1 },
        ],
        budget: budget({ value: 700 * MB }),
      })
      await flush()
      expect([...loop.held.keys()]).toEqual(["a"])

      loop.held.get("a")?.end()
      expect(await loop.ended).toBe("recycled")
      expect([...loop.held.keys()]).toEqual([])
    } finally {
      warned.mockRestore()
    }
  })

  // Return `recycled` at once to watch a full worker drop the work it holds.
  test("past 60% of its memory, it lets what it holds finish, then is recycled", async () => {
    jest.useFakeTimers()
    const warned = spyOn(console, "warn").mockImplementation(() => {})
    const rss = { value: 100 * MB }

    try {
      const loop = startLoop({
        slots: 2,
        ready: [{ id: "a", attempt: 1 }],
        budget: budget(rss),
      })
      await flush()
      const ended = loop.ended.then((end) => end)

      rss.value = 700 * MB
      jest.advanceTimersByTime(1_000)
      await flush()

      // It claims nothing more, and the item it holds goes on.
      const claims = loop.filters.length
      jest.advanceTimersByTime(5_000)
      await flush()
      expect(loop.filters).toHaveLength(claims)
      expect(loop.held.get("a")?.signal.aborted).toBe(false)

      loop.held.get("a")?.end()
      expect(await ended).toBe("recycled")
      expect(warned).toHaveBeenCalledTimes(1)
    } finally {
      warned.mockRestore()
    }
  })

  // Drop the memory timer to watch a worker holding all its slots grow past its memory.
  test("past all of its memory, it aborts what it holds as out of memory", async () => {
    jest.useFakeTimers()
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const rss = { value: 100 * MB }

    try {
      const loop = startLoop({
        slots: 1,
        ready: [{ id: "a", attempt: 1 }],
        budget: budget(rss),
      })
      await flush()
      const { signal } = loop.held.get("a") ?? {}

      rss.value = 1_100 * MB
      jest.advanceTimersByTime(1_000)
      await flush()

      expect(signal?.reason).toBeInstanceOf(WorkerOutOfMemoryError)
      expect(await loop.ended).toBe("recycled")
    } finally {
      logged.mockRestore()
    }
  })
})

describe("holdClaim", () => {
  // Read `signal.aborted` alone to watch a run that filled its worker retry as if a deploy stopped
  // it, never spending its attempts.
  test.each([
    ["a stop", new Error("stopped"), false],
    ["out of memory", new WorkerOutOfMemoryError("full"), true],
  ])("a claim aborted by %s spends its attempt: %p", async (_name, reason, spentAttempt) => {
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const signal = new AbortController()
    const handBacks: { readonly spentAttempt: boolean }[] = []

    try {
      await holdClaim({
        name: "run 'r1'",
        claimedAt: Date.now(),
        signal: signal.signal,
        attempt: 1,
        renew: async () => true,
        handBack: async (outcome) => {
          handBacks.push(outcome)
          return true
        },
        execute: async (leased) => {
          signal.abort(reason)
          throw leased.reason
        },
      })

      expect(handBacks).toMatchObject([{ spentAttempt }])
    } finally {
      logged.mockRestore()
    }
  })
})
