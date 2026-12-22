import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import { DomainEventService, ORCHESTRATOR_READER } from "../src/events"
import { type EventLane, EventReaderPlaces } from "../src/events/reader"
import { InMemoryStorage } from "../src/storage"

const projectId = "project"

function controlled() {
  let resolve: (finished: boolean) => void = () => {}
  const finished = new Promise<boolean>((done) => {
    resolve = done
  })
  return { finished, resolve }
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve()
}

describe("EventReaderPlaces", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  type Saved = Readonly<Record<string, string>>

  function placesOf(save?: (places: Saved) => Promise<void>) {
    const saved: Saved[] = []
    const places = new EventReaderPlaces(async (reached) => {
      const written = Object.fromEntries(reached)
      if (save) return save(written)
      saved.push(written)
    })
    return { places, saved }
  }

  async function nextWrite(): Promise<void> {
    jest.advanceTimersByTime(1_000)
    await settle()
  }

  // Reproduce: move to the last finished batch in `advance`, whatever comes before it.
  test("a batch that is not finished holds its lane's place before it", async () => {
    const { places, saved } = placesOf()
    const lane = places.lane("a")
    const [first, second] = [controlled(), controlled()]

    lane.passed("1")
    lane.passed("2", first.finished)
    lane.passed("3", second.finished)
    lane.passed("4")
    second.resolve(true)
    await settle()
    await nextWrite()
    expect(saved).toEqual([{ a: "1" }])

    first.resolve(true)
    await settle()
    expect(saved).toEqual([{ a: "1" }, { a: "4" }])
  })

  // Reproduce: drop `forget`; a job that retries for a day keeps every batch read meanwhile.
  test("what finished behind a held batch takes no room", async () => {
    const { places } = placesOf()
    const lane = places.lane("a")

    lane.passed("0", controlled().finished)
    for (let batch = 0; batch < 1_000; batch++) lane.passed(`b${batch}`, Promise.resolve(true))
    await settle()

    expect(lane["batches"]).toHaveLength(2)
  })

  // Reproduce: give each lane a timer of its own; a project of fifty lanes writes fifty times.
  test("writes every lane that moved at once, at most once a second, and once more when it closes", async () => {
    const { places, saved } = placesOf()
    const [a, b, held] = [places.lane("a"), places.lane("b"), places.lane("held")]
    held.passed("1", controlled().finished)

    for (const cursor of ["1", "2", "3"]) {
      a.passed(cursor)
      b.passed(cursor)
    }
    await settle()
    expect(saved).toEqual([{ a: "1" }])

    jest.advanceTimersByTime(999)
    await settle()
    expect(saved).toHaveLength(1)

    jest.advanceTimersByTime(1)
    await settle()
    expect(saved).toEqual([{ a: "1" }, { a: "3", b: "3" }])

    b.passed("4")
    await places.close()
    expect(saved.at(-1)).toEqual({ b: "4" })
    expect(jest.getTimerCount()).toBe(0)
  })

  // Reproduce: write in `keep` whatever moved; the timer of a quiet project never ends.
  test("writes nothing while no lane moves", async () => {
    const { places, saved } = placesOf()

    places.lane("a").passed("1")
    await settle()
    await nextWrite()

    expect(saved).toHaveLength(1)
    expect(jest.getTimerCount()).toBe(0)
  })

  // Reproduce: drop what `write` could not save, or let it hide what moved since.
  test("a write that fails is tried again, with what moved meanwhile", async () => {
    const tried: Saved[] = []
    let writing = Promise.withResolvers<void>()
    const { places } = placesOf((written) => {
      tried.push(written)
      writing = Promise.withResolvers<void>()
      return writing.promise
    })
    const failWrite = async () => {
      writing.reject(new Error("storage unavailable"))
      await settle()
      await nextWrite()
    }
    const [a, b] = [places.lane("a"), places.lane("b")]
    const error = spyOn(console, "error").mockImplementation(() => {})

    try {
      a.passed("1")
      b.passed("1")
      await failWrite()
      expect(tried).toEqual([{ a: "1" }, { a: "1", b: "1" }])

      a.passed("2")
      await failWrite()
      expect(tried.at(-1)).toEqual({ a: "2", b: "1" })
    } finally {
      writing.resolve()
      await places.close()
      error.mockRestore()
    }
  })
})

describe("readAs", () => {
  const finished = async () => ({ finished: Promise.resolve(true) })

  function fixture() {
    const storage = new InMemoryStorage()
    const events = new DomainEventService({ projectId, storage })

    /** Where each read of the log started. */
    const reads: (string | undefined)[] = []
    const readLog = storage.events.read.bind(storage.events)
    storage.events.read = (input) => {
      reads.push(input.after)
      return readLog(input)
    }

    return {
      events,
      reads,
      lag: () => storage.events.readers.lag({ projectId, reader: ORCHESTRATOR_READER }),
      read: (...lanes: readonly EventLane[]) =>
        events.readAs({ reader: ORCHESTRATOR_READER, lanes }),
      log: (type: "pipeline.run.finished" | "sync.run.finished") =>
        events.append({
          events: [
            type === "pipeline.run.finished"
              ? { type, payload: { pipelineId: "p", runId: "run", status: "succeeded" } }
              : { type, payload: { syncId: "s", runId: "run", status: "succeeded" } },
          ],
        }),
    }
  }

  async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
    while (!(await condition())) await new Promise((resolve) => setImmediate(resolve))
  }

  // Reproduce: pass over an empty page without keeping its cursor, in `handlePage`.
  test("a lane moves past events it does not want", async () => {
    const { lag, log, read } = fixture()
    const reader = await read({
      name: "sync:s",
      types: ["sync.run.finished"],
      handle: finished,
    })
    await log("pipeline.run.finished")
    expect(await lag()).toMatchObject({ events: 1 })

    for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve))
    await reader.stop()
    expect(await lag()).toMatchObject({ events: 0 })
  })

  // Reproduce: read every lane through one subscription; the other lane waits for the busy one.
  test("a lane that is busy holds back no other, and is the one that is behind", async () => {
    const { lag, log, read } = fixture()
    const busy = Promise.withResolvers<boolean>()
    let handled = 0

    const reader = await read(
      {
        name: "busy",
        types: ["pipeline.run.finished"],
        handle: async () => {
          await busy.promise
          return finished()
        },
      },
      {
        name: "free",
        types: ["pipeline.run.finished", "sync.run.finished"],
        handle: (batch) => {
          handled += batch.length
          return finished()
        },
      }
    )
    await log("pipeline.run.finished")
    await log("sync.run.finished")
    await waitFor(() => handled === 2)
    expect(await lag()).toMatchObject({ lane: "busy", events: 2 })

    busy.resolve(true)
    await reader.stop()
  })

  // Reproduce: drop `startFrom` from `readAs`; each lane reads alone what was logged meanwhile.
  test("lanes that go on from one place share the reads that catch them up", async () => {
    const { events, log, read, reads } = fixture()
    const handled: string[] = []
    const lanes = ["a", "b", "c", "d"].map(
      (name): EventLane => ({
        name,
        types: ["pipeline.run.finished"],
        handle: (batch) => {
          for (const _ of batch) handled.push(name)
          return finished()
        },
      })
    )

    const before = await read(...lanes)
    await before.stop()
    for (let event = 0; event < 3; event++) await log("pipeline.run.finished")

    const last = await events.latestCursor()
    reads.length = 0
    const reader = await read(...lanes)
    await waitFor(() => handled.length === lanes.length * 3)
    await reader.stop()

    expect([...handled].sort()).toEqual([..."aaabbbcccddd"])
    expect(reads.filter((after) => after !== last)).toHaveLength(1)
  })

  // Reproduce: close the places before the lanes settled in `stop`; a restart reads the batch again.
  test("a stop keeps the place of a batch that finishes meanwhile", async () => {
    const { lag, log, read } = fixture()
    const left = Promise.withResolvers<boolean>()
    let handed = false

    const reader = await read({
      name: "a",
      types: ["pipeline.run.finished"],
      handle: async () => {
        handed = true
        return { finished: left.promise }
      },
    })
    await log("pipeline.run.finished")
    await waitFor(() => handed)

    const stopped = reader.stop()
    for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve))
    left.resolve(true)
    await stopped
    expect(await lag()).toMatchObject({ events: 0 })
  })
})
