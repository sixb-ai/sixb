import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import { DomainEventService, ORCHESTRATOR_READER } from "../src/events"
import { EventReaderPlace } from "../src/events/reader"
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

describe("EventReaderPlace", () => {
  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  function placeOf(save?: (cursor: string) => Promise<void>) {
    const saved: string[] = []
    const place = new EventReaderPlace(
      save ??
        (async (cursor) => {
          saved.push(cursor)
        })
    )
    return { place, saved }
  }

  // Reproduce: move to the last finished batch in `advance`, whatever comes before it.
  test("a batch that is not finished holds the place before it", async () => {
    const { place, saved } = placeOf()
    const [first, second] = [controlled(), controlled()]

    place.passed("a")
    place.passed("b", first.finished)
    place.passed("c", second.finished)
    place.passed("d")
    second.resolve(true)
    await settle()
    jest.advanceTimersByTime(1_000)
    await settle()
    expect(saved).toEqual(["a"])

    first.resolve(true)
    await settle()
    expect(saved).toEqual(["a", "d"])
  })

  // Reproduce: drop `forget`; a job that retries for a day keeps every batch read meanwhile.
  test("what finished behind a held batch takes no room", async () => {
    const { place } = placeOf()

    place.passed("a", controlled().finished)
    for (let batch = 0; batch < 1_000; batch++) place.passed(`b${batch}`, Promise.resolve(true))
    await settle()

    expect(place["batches"]).toHaveLength(2)
  })

  // Reproduce: save in `passed` directly; every batch is a write.
  test("writes at most once a second, and once more when it closes", async () => {
    const { place, saved } = placeOf()

    for (const cursor of ["a", "b", "c"]) place.passed(cursor)
    await settle()
    expect(saved).toEqual(["a"])

    jest.advanceTimersByTime(999)
    await settle()
    expect(saved).toEqual(["a"])

    jest.advanceTimersByTime(1)
    await settle()
    expect(saved).toEqual(["a", "c"])

    place.passed("d")
    await place.close()
    expect(saved).toEqual(["a", "c", "d"])
    expect(jest.getTimerCount()).toBe(0)
  })

  // Reproduce: set `saved` before the write in `write`; the place it lost is never written again.
  test("a write that fails is tried again", async () => {
    const tried: string[] = []
    const { place } = placeOf(async (cursor) => {
      tried.push(cursor)
      if (tried.length === 1) throw new Error("storage unavailable")
    })
    const error = spyOn(console, "error").mockImplementation(() => {})

    try {
      place.passed("a")
      await settle()
      jest.advanceTimersByTime(1_000)
      await settle()
      expect(tried).toEqual(["a", "a"])
    } finally {
      error.mockRestore()
    }
    await place.close()
  })
})

// Reproduce: pass over an empty page without keeping its cursor, in `readPageAs`.
test("a reader moves past events it does not want", async () => {
  const storage = new InMemoryStorage()
  const events = new DomainEventService({ projectId, storage })
  const lag = () => storage.events.readers.lag({ projectId, reader: ORCHESTRATOR_READER })

  const reader = await events.readAs({ reader: ORCHESTRATOR_READER, types: [] }, async () => ({
    finished: Promise.resolve(true),
  }))
  await events.append({
    events: [
      {
        type: "pipeline.run.finished",
        payload: { pipelineId: "pipeline", runId: "run", status: "succeeded" },
      },
    ],
  })
  expect(await lag()).toMatchObject({ events: 1 })

  for (let turn = 0; turn < 10; turn++) await new Promise((resolve) => setImmediate(resolve))
  await reader.stop()
  expect(await lag()).toEqual({ events: 0, since: null, missed: false })
})
