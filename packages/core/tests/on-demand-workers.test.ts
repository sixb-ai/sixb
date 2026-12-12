import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import type { SixbHostView } from "../src/runtime/host"
import type { ReadyCount } from "../src/storage/run-claim"
import {
  OnDemandWorkers,
  type RunningWorker,
  type StartedWorker,
  type WorkerKind,
  type WorkerProvider,
  type WorkerRequest,
  type WorkerSize,
} from "../src/workers"

afterEach(() => {
  jest.useRealTimers()
})

/** `setImmediate` stays real under Bun's fake timers, so this drains every pending microtask. */
async function flush(turns = 10): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

/** One look's wait at a time: a look reads the clock only once the timers have run. */
async function advance(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 1_000) {
    jest.advanceTimersByTime(Math.min(left, 1_000))
    await flush()
  }
}

/** A provider with room for `room` workers, whose workers run until the test exits them. */
class FakeProvider implements WorkerProvider {
  readonly requests: WorkerRequest[] = []
  readonly retired: string[] = []
  readonly workers = new Map<string, RunningWorker>()
  private readonly exits = new Map<string, (code: number | null) => void>()

  constructor(public room = Number.POSITIVE_INFINITY) {}

  cannotRun(): string | null {
    return null
  }

  async start(request: WorkerRequest): Promise<StartedWorker | null> {
    if (this.workers.size >= this.room) return null
    this.requests.push(request)
    const worker = { id: request.id, kind: request.kind, size: request.size, startedAt: new Date() }
    this.workers.set(worker.id, worker)
    const exited = new Promise<number | null>((resolve) => this.exits.set(worker.id, resolve))
    return { ...worker, exited }
  }

  async running(): Promise<readonly RunningWorker[]> {
    return [...this.workers.values()]
  }

  async retire(id: string): Promise<void> {
    this.retired.push(id)
  }

  async close(): Promise<void> {}

  /** The retired workers exit, killed by the ask while they were still starting. */
  exitRetired(): void {
    for (const id of this.retired) {
      this.workers.delete(id)
      this.exits.get(id)?.(null)
    }
  }

  exitAll(kind: string, code: number | null): void {
    for (const [id, worker] of this.workers) {
      if (worker.kind !== kind) continue
      this.workers.delete(id)
      this.exits.get(id)?.(code)
    }
  }

  started(): string[] {
    return this.requests.map((request) => `${request.kind}:${request.size}`)
  }
}

type Ready = Record<string, ReadyCount[]>

function fakeKind(kind: string, slots: number, ready: Ready, extra: Partial<WorkerKind> = {}) {
  return {
    kind,
    slots,
    required: () => true,
    create: () => {
      throw new Error("not built in this test")
    },
    ready: async () => ready[kind] ?? [],
    ...extra,
  } satisfies WorkerKind
}

function group(
  size: WorkerSize,
  count: number,
  options: { waited?: number; retries?: number; oldest?: number } = {}
): ReadyCount {
  return {
    size,
    count,
    waited: options.waited ?? count,
    retries: options.retries ?? 0,
    oldest: new Date(options.oldest ?? 0),
  }
}

function startPass(kinds: readonly WorkerKind[], provider: FakeProvider) {
  const pass = new OnDemandWorkers({
    host: {} as SixbHostView,
    kinds,
    provider,
    args: (kind, size) => ["worker", kind, "--size", size],
  })
  void pass.start()
  return pass
}

describe("OnDemandWorkers", () => {
  // Count every running worker as starting, or none, to watch it start too many or too few.
  test("starts a worker per slots of waiting work, counting those still starting", async () => {
    jest.useFakeTimers()
    const ready: Ready = { sync: [group("small", 17)] }
    const provider = new FakeProvider()
    const pass = startPass([fakeKind("sync", 8, ready)], provider)

    await flush()
    expect(provider.started()).toEqual(["sync:small", "sync:small", "sync:small"])
    expect(provider.requests[0]?.args).toEqual(["worker", "sync", "--size", "small"])
    expect(provider.requests[0]?.id).toMatch(/^sync-[0-9a-f]{8}$/)

    // Still booting: the three take the work, so none more start.
    await advance(2_000)
    expect(provider.requests).toHaveLength(3)

    // Past their start, they took what they could: only what waited past their poll needs more.
    ready.sync = [group("small", 17, { waited: 0 })]
    await advance(10_000)
    expect(provider.requests).toHaveLength(3)

    ready.sync = [group("small", 25, { waited: 9 })]
    await advance(2_000)
    expect(provider.requests).toHaveLength(5)

    await pass.stop()
  })

  // Block every kind when a start finds no room to watch a chat wait behind a large pipeline;
  // block none to watch small pipelines take the room it waits for.
  test("a size without room holds back newer work of its kind only", async () => {
    jest.useFakeTimers()
    const ready: Ready = {
      pipeline: [group("large", 1, { oldest: 1 }), group("small", 3, { oldest: 2 })],
      agent: [group("small", 1, { oldest: 3 })],
    }
    const provider = new FakeProvider(0)
    const pass = startPass([fakeKind("pipeline", 1, ready), fakeKind("agent", 8, ready)], provider)
    await flush()
    expect(provider.started()).toEqual([])

    // Room for one: the large pipeline has none of its own, so the chat gets it.
    provider.room = 1
    provider.start = async function (this: FakeProvider, request) {
      if (request.size === "large") return null
      return FakeProvider.prototype.start.call(this, request)
    }
    await advance(2_000)
    expect(provider.started()).toEqual(["agent:small"])

    await pass.stop()
  })

  // Retire every worker to watch a chat stop for a pipeline; retire none to watch the large
  // pipeline wait behind idle workers and newer small ones.
  test("work without room retires idle workers and its own kind's newer work, no other kind", async () => {
    jest.useFakeTimers()
    const ready: Ready = {
      sync: [group("small", 1, { oldest: 2 })],
      pipeline: [group("small", 1, { oldest: 5 })],
      agent: [group("small", 1, { oldest: 6 })],
    }
    const provider = new FakeProvider(3)
    const kinds = [
      fakeKind("sync", 8, ready),
      fakeKind("pipeline", 1, ready),
      fakeKind("agent", 8, ready),
    ]
    const pass = startPass(kinds, provider)
    await flush()
    expect(provider.started()).toEqual(["sync:small", "pipeline:small", "agent:small"])
    const [sync, pipeline] = provider.requests.map((request) => request.id)

    // Past their start, each took its work.
    ready.sync = [group("small", 1, { oldest: 2, waited: 0 })]
    ready.pipeline = [group("small", 1, { oldest: 5, waited: 0 })]
    ready.agent = [group("small", 1, { oldest: 6, waited: 0 })]
    await advance(10_000)

    // The syncs are done, a large pipeline waits from before the small one, and a chat waits.
    ready.sync = []
    ready.pipeline = [group("large", 1, { oldest: 1 }), group("small", 1, { oldest: 5 })]
    ready.agent = [group("small", 1, { oldest: 6, waited: 0 })]
    await advance(2_000)
    expect(provider.retired).toEqual([sync, pipeline])
    expect(provider.started()).toHaveLength(3)

    // While they finish they are asked once, and the small pipeline waits behind the large one.
    await advance(2_000)
    expect(provider.retired).toEqual([sync, pipeline])
    expect(provider.started()).toHaveLength(3)

    // They exit: the large pipeline gets their room, then the small one what is left. A retired
    // worker that exits young is no failure to back off from.
    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      provider.exitRetired()
      await advance(2_000)
      expect(provider.started().slice(3)).toEqual(["pipeline:large", "pipeline:small"])
      expect(logged).not.toHaveBeenCalled()
    } finally {
      logged.mockRestore()
    }

    await pass.stop()
  })

  // Count every young worker as starting to watch work queued just after a start wait 10 s while
  // room sits idle.
  test("work ready after a young worker started is started for once its poll has passed", async () => {
    jest.useFakeTimers()
    const ready: Ready = { pipeline: [group("small", 4)] }
    const provider = new FakeProvider()
    const pass = startPass([fakeKind("pipeline", 1, ready)], provider)
    await flush()
    expect(provider.started()).toHaveLength(4)

    // They took the first four; four more are queued since, not yet past a running worker's poll.
    await advance(1_000)
    ready.pipeline = [group("small", 4, { oldest: Date.now(), waited: 0 })]
    await advance(2_000)
    expect(provider.started()).toHaveLength(4)

    ready.pipeline = [group("small", 4, { oldest: Date.now() - 2_000 })]
    await advance(2_000)
    expect(provider.started()).toHaveLength(8)

    await pass.stop()
  })

  // Retire young workers, or those of a kind that could not be counted, to watch room made by
  // stopping work that is still wanted.
  test("making room leaves workers still starting, and kinds that could not be counted", async () => {
    jest.useFakeTimers()
    const logged = spyOn(console, "error").mockImplementation(() => {})
    let agentCounts = true
    const ready: Ready = {
      sync: [group("small", 1, { oldest: 2 })],
      agent: [group("small", 1, { oldest: 3 })],
    }
    const agent = fakeKind("agent", 8, ready, {
      ready: async () => {
        if (!agentCounts) throw new Error("database unreachable")
        return ready.agent ?? []
      },
    })
    const provider = new FakeProvider(2)

    try {
      const pass = startPass(
        [fakeKind("sync", 8, ready), agent, fakeKind("pipeline", 1, ready)],
        provider
      )
      await flush()
      expect(provider.started()).toEqual(["sync:small", "agent:small"])

      // Both took their work. A pipeline waits, while the sync worker is still starting.
      ready.sync = []
      agentCounts = false
      ready.pipeline = [group("large", 1, { oldest: 1 })]
      await advance(2_000)
      expect(provider.retired).toEqual([])

      // Past its start, the idle sync worker makes room; the agent worker is left.
      await advance(10_000)
      expect(provider.retired).toEqual([provider.requests[0]?.id])

      await pass.stop()
    } finally {
      logged.mockRestore()
    }
  })

  // Wait on the look's count to watch a database that never answers hold up the orchestrator.
  test("stops while a count the database never answers is pending", async () => {
    jest.useFakeTimers()
    const provider = new FakeProvider()
    const kind = fakeKind("sync", 8, {}, { ready: () => new Promise<never>(() => {}) })
    const pass = startPass([kind], provider)
    await flush()

    let stopped = false
    void pass.stop().then(() => {
      stopped = true
    })
    await flush()
    expect(stopped).toBe(true)
  })

  // Count retries as first tries to watch eight retries start one worker, then one more a look.
  test("each waiting retry gets a worker of its own", async () => {
    jest.useFakeTimers()
    const ready: Ready = { sync: [group("small", 10, { retries: 3 })] }
    const provider = new FakeProvider()
    const pass = startPass([fakeKind("sync", 8, ready)], provider)

    await flush()
    // Three retries, each alone, and seven first tries for one worker of eight slots.
    expect(provider.started()).toHaveLength(4)

    await pass.stop()
  })

  // Never let a wait starve, or block nothing once it has, to watch newer chats keep the room a
  // large pipeline waits for.
  test("work that found no room for a minute holds back newer work of every kind", async () => {
    jest.useFakeTimers()
    const ready: Ready = {
      pipeline: [group("large", 1, { oldest: 1 })],
      agent: [group("small", 1, { oldest: 5 })],
      sync: [group("small", 1, { oldest: 6 })],
    }
    const provider = new FakeProvider(2)
    provider.start = async function (this: FakeProvider, request) {
      if (request.size === "large") return null
      return FakeProvider.prototype.start.call(this, request)
    }
    const kinds = [
      fakeKind("pipeline", 1, ready),
      fakeKind("agent", 8, ready),
      fakeKind("sync", 8, ready),
    ]
    const pass = startPass(kinds, provider)
    await flush()
    expect(provider.started()).toEqual(["agent:small", "sync:small"])
    const [agent, sync] = provider.requests.map((request) => request.id)

    // Other kinds go on at first: their workers keep running, still needed.
    await advance(58_000)
    expect(provider.retired).toEqual([])

    // A minute on, the newer chats' and syncs' workers finish what they hold, and none start.
    await advance(2_000)
    expect(provider.retired).toEqual([agent, sync])
    provider.exitRetired()
    ready.agent = [group("small", 1, { oldest: 9 })]
    await advance(2_000)
    expect(provider.started()).toHaveLength(2)

    // Once it starts, the rest go on, oldest first, in the room left.
    provider.start = FakeProvider.prototype.start
    await advance(2_000)
    expect(provider.started().slice(2)).toEqual(["pipeline:large", "sync:small"])

    await pass.stop()
  })

  // Block on a size the provider can never run to watch every newer kind wait for good.
  test("a size the provider can never run is said once, and holds back nothing", async () => {
    jest.useFakeTimers()
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const ready: Ready = {
      pipeline: [group("xlarge", 1, { oldest: 1 }), group("small", 1, { oldest: 2 })],
    }
    const provider = new FakeProvider()
    provider.cannotRun = (size?: WorkerSize) => (size === "xlarge" ? "too big" : null)

    try {
      const pass = startPass([fakeKind("pipeline", 1, ready)], provider)
      await flush()
      await advance(4_000)
      expect(provider.started()).toEqual(["pipeline:small"])
      expect(logged).toHaveBeenCalledTimes(1)
      await pass.stop()
    } finally {
      logged.mockRestore()
    }
  })

  // Let one kind's failure end the look to watch syncs stop starting while chats can't be counted.
  test("a kind whose work cannot be counted, or whose worker cannot start, stops no other", async () => {
    jest.useFakeTimers()
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const ready: Ready = { sync: [group("small", 1, { oldest: 2 })] }
    const provider = new FakeProvider()
    const agent = fakeKind("agent", 8, ready, {
      ready: async () => {
        throw new Error("database unreachable")
      },
    })
    const workflow = fakeKind("workflow", 1, { workflow: [group("small", 1, { oldest: 1 })] })
    provider.start = async function (this: FakeProvider, request) {
      if (request.kind === "workflow") throw new Error("no such command")
      return FakeProvider.prototype.start.call(this, request)
    }

    try {
      const pass = startPass([agent, workflow, fakeKind("sync", 8, ready)], provider)
      await flush()
      expect(provider.started()).toEqual(["sync:small"])
      expect(logged).toHaveBeenCalledTimes(2)
      await pass.stop()
    } finally {
      logged.mockRestore()
    }
  })

  // Drop the back-off to watch a worker that cannot start restart every look; back off on every
  // exit to watch a worker that filled up stall its kind.
  test("a kind and size whose worker fails while starting backs off, doubling", async () => {
    jest.useFakeTimers()
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const ready: Ready = {
      workflow: [group("small", 1)],
      sync: [group("small", 1, { waited: 0 })],
    }
    const provider = new FakeProvider()

    try {
      const pass = startPass([fakeKind("workflow", 1, ready), fakeKind("sync", 8, ready)], provider)
      await flush()
      expect(provider.started()).toEqual(["workflow:small", "sync:small"])

      /** Exits the workflow worker half a second into a look's wait, then waits out `ms`. */
      const startsAfter = async (ms: number, code: number | null = 1) => {
        const before = provider.started().filter((name) => name === "workflow:small").length
        await advance(500)
        provider.exitAll("workflow", code)
        await flush()
        await advance(ms - 500)
        return provider.started().filter((name) => name === "workflow:small").length - before
      }

      // Looks come every 2 s: a 1 s back-off skips none, 2 s one, 4 s two.
      expect(await startsAfter(2_000)).toBe(1)
      expect(await startsAfter(2_000)).toBe(0)
      expect(await startsAfter(2_000)).toBe(1)
      expect(await startsAfter(2_000)).toBe(0)
      expect(await startsAfter(2_000)).toBe(0)
      expect(await startsAfter(2_000)).toBe(1)
      expect(logged).toHaveBeenCalledTimes(3)

      // The other kind never stopped: its worker is still the first one.
      expect(provider.started().filter((name) => name === "sync:small")).toHaveLength(1)

      // A worker that lives past its start ends the back-off: the next failure waits 1 s, not 8.
      await advance(12_000)
      expect(await startsAfter(2_000, 0)).toBe(1)
      expect(await startsAfter(2_000)).toBe(1)
      expect(logged).toHaveBeenCalledTimes(4)

      // One that ends on its own as soon as it started, full after one run, is no failure.
      expect(await startsAfter(2_000, 0)).toBe(1)
      expect(await startsAfter(2_000, 0)).toBe(1)
      expect(logged).toHaveBeenCalledTimes(4)

      await pass.stop()
    } finally {
      logged.mockRestore()
    }
  })

  // Double the back-off for each worker that fails to watch two failing together wait 2 s.
  test("workers of one kind and size that fail together back it off once", async () => {
    jest.useFakeTimers()
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const ready: Ready = { workflow: [group("small", 2)] }
    const provider = new FakeProvider()

    try {
      const pass = startPass([fakeKind("workflow", 1, ready)], provider)
      await flush()
      expect(provider.started()).toHaveLength(2)

      // Half a second into a look's wait: a 1 s back-off lets the next look start them again.
      await advance(500)
      provider.exitAll("workflow", 1)
      await flush()
      await advance(1_500)
      expect(provider.started()).toHaveLength(4)

      await pass.stop()
    } finally {
      logged.mockRestore()
    }
  })

  // Stop waking the look to watch a chat wait up to 2 s for its worker.
  test("a kind's wake starts its worker without waiting for the next look", async () => {
    jest.useFakeTimers()
    const ready: Ready = {}
    let wake = () => {}
    const provider = new FakeProvider()
    const kind = fakeKind("agent", 8, ready, {
      wakeOn: async (_host, onQueued) => {
        wake = onQueued
        return () => {}
      },
    })
    const pass = startPass([kind], provider)
    await flush()

    await advance(500)
    ready.agent = [group("small", 1)]
    wake()
    await flush()
    expect(provider.started()).toEqual(["agent:small"])

    await pass.stop()
  })

  // Rethrow instead of logging to watch one outage end the orchestrator.
  test("a look that fails is reported once, and the next look goes on", async () => {
    jest.useFakeTimers()
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const info = spyOn(console, "info").mockImplementation(() => {})
    let failing = true
    const ready: Ready = { sync: [group("small", 1)] }
    const provider = new FakeProvider()
    const kind = fakeKind("sync", 8, ready, {
      ready: async () => {
        if (failing) throw new Error("database unreachable")
        return ready.sync ?? []
      },
    })

    try {
      const pass = startPass([kind], provider)
      await flush()
      await advance(2_000)
      await advance(2_000)
      expect(logged).toHaveBeenCalledTimes(1)
      expect(provider.started()).toEqual([])

      failing = false
      await advance(2_000)
      expect(provider.started()).toEqual(["sync:small"])

      await pass.stop()
    } finally {
      logged.mockRestore()
      info.mockRestore()
    }
  })
})
