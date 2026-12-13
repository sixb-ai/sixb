import { describe, expect, test } from "bun:test"
import { MultiplexedWorker, type WorkSource } from "../src/workers/multiplexed-worker"

function deferred<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("MultiplexedWorker", () => {
  test("isolates realtime and compute pools so a blocked compute job never stalls realtime", async () => {
    const computeGate = deferred()
    const events: string[] = []

    const computeQueue = ["pipe-1"]
    const realtimeQueue = ["chat-1", "chat-2"]

    const computeSource: WorkSource<string> = {
      kind: "pipeline",
      class: "compute",
      sized: true,
      what: "a pipeline run",
      claim: async () => computeQueue.shift() ?? null,
      hold: async (id) => {
        events.push(`start:${id}`)
        await computeGate.promise
        events.push(`end:${id}`)
      },
    }

    const realtimeSource: WorkSource<string> = {
      kind: "agent",
      class: "realtime",
      sized: false,
      what: "agent work",
      claim: async () => realtimeQueue.shift() ?? null,
      hold: async (id) => {
        events.push(`done:${id}`)
      },
    }

    const worker = new MultiplexedWorker({
      sources: [computeSource, realtimeSource],
      realtimeConcurrency: 2,
      computeConcurrency: 1,
      maxJobs: 3,
      idlePollMs: 10,
    })

    await worker.start()
    // Wait until both realtime jobs finish even while the compute job is still blocked.
    for (let i = 0; i < 50 && !events.includes("done:chat-2"); i += 1) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(events).toContain("start:pipe-1")
    expect(events).toContain("done:chat-1")
    expect(events).toContain("done:chat-2")
    expect(events).not.toContain("end:pipe-1")

    computeGate.resolve()
    await worker.wait()
    expect(events).toContain("end:pipe-1")
  })

  test("enforces --max-jobs atomically across pools and runs stop/drain hooks before resolving", async () => {
    const held: string[] = []
    let stopped = false
    let drained = false
    const aQueue = ["a1", "a2"]
    const bQueue = ["b1", "b2"]

    const sourceA: WorkSource<string> = {
      kind: "sync",
      class: "compute",
      sized: true,
      what: "a sync run",
      start: async () => {},
      claim: async () => aQueue.shift() ?? null,
      hold: async (id) => {
        held.push(id)
      },
      stop: async () => {
        stopped = true
      },
      drain: async () => {
        drained = true
      },
    }

    const sourceB: WorkSource<string> = {
      kind: "agent",
      class: "realtime",
      sized: false,
      what: "agent work",
      claim: async () => bQueue.shift() ?? null,
      hold: async (id) => {
        held.push(id)
      },
    }

    const worker = new MultiplexedWorker({
      sources: [sourceA, sourceB],
      realtimeConcurrency: 2,
      computeConcurrency: 2,
      maxJobs: 1,
      idlePollMs: 10,
    })

    await worker.start()
    await worker.wait()
    expect(held).toHaveLength(1)
    expect(stopped).toBe(true)
    expect(drained).toBe(true)
  })

  test("exits cleanly on --idle-timeout once all pools finish empty rotations", async () => {
    let drained = false
    const queue = ["sync-1"]
    const done: string[] = []

    const source: WorkSource<string> = {
      kind: "sync",
      class: "compute",
      sized: true,
      what: "a sync run",
      claim: async () => queue.shift() ?? null,
      hold: async (id) => {
        done.push(id)
      },
      drain: async () => {
        drained = true
      },
    }

    const worker = new MultiplexedWorker({
      sources: [source],
      computeConcurrency: 1,
      idleTimeoutMs: 40,
      idlePollMs: 10,
    })

    await worker.start()
    await worker.wait()
    expect(done).toEqual(["sync-1"])
    expect(drained).toBe(true)
  })

  test("skips unsized sources completely when sizes excludes small", async () => {
    let unsizedPolls = 0
    const seenSizes: unknown[] = []

    const unsized: WorkSource<string> = {
      kind: "projection",
      class: "compute",
      sized: false,
      what: "a projection run",
      claim: async () => {
        unsizedPolls += 1
        return null
      },
      hold: async () => {},
    }

    const sized: WorkSource<string> = {
      kind: "pipeline",
      class: "compute",
      sized: true,
      what: "a pipeline run",
      claim: async ({ sizes }) => {
        seenSizes.push(sizes)
        return seenSizes.length === 1 ? "big-pipe" : null
      },
      hold: async () => {},
    }

    const worker = new MultiplexedWorker({
      sources: [unsized, sized],
      sizes: ["large"],
      computeConcurrency: 1,
      maxJobs: 1,
      idlePollMs: 10,
    })

    expect(worker.kinds).toEqual(["pipeline"])
    await worker.start()
    await worker.wait()
    expect(unsizedPolls).toBe(0)
    expect(seenSizes).toEqual([["large"]])
  })

  test("respects per-source maxSlots cap so background jobs cannot starve interactive turns", async () => {
    const jobGate = deferred()
    let activeJobs = 0
    let maxJobsConcurrent = 0
    const jobs = ["j1", "j2", "j3"]
    const chats = ["c1", "c2"]
    const completedChats: string[] = []

    const bgJobs: WorkSource<string> = {
      kind: "agent-jobs",
      class: "realtime",
      sized: false,
      what: "an agent job",
      maxSlots: (slots) => Math.max(1, Math.floor(slots / 2)),
      claim: async () => jobs.shift() ?? null,
      hold: async () => {
        activeJobs += 1
        maxJobsConcurrent = Math.max(maxJobsConcurrent, activeJobs)
        await jobGate.promise
        activeJobs -= 1
      },
    }

    const chatSource: WorkSource<string> = {
      kind: "agent",
      class: "realtime",
      sized: false,
      what: "agent work",
      claim: async () => chats.shift() ?? null,
      hold: async (id) => {
        completedChats.push(id)
      },
    }

    const worker = new MultiplexedWorker({
      sources: [bgJobs, chatSource],
      realtimeConcurrency: 2,
      idlePollMs: 10,
    })

    await worker.start()
    for (let i = 0; i < 50 && completedChats.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(completedChats).toEqual(["c1", "c2"])
    expect(maxJobsConcurrent).toBe(1)

    jobGate.resolve()
    await worker.stop()
  })
})
