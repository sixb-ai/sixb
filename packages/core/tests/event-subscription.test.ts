import { afterEach, describe, expect, jest, mock, test } from "bun:test"
import { DomainEventService, type EventDraft, type StoredDomainEvent } from "../src/events"
import { InMemoryStorage, type ReadEventsInput, StorageCursorExpiredError } from "../src/storage"

const PROJECT = "project"

afterEach(() => {
  jest.useRealTimers()
})

describe("event subscriptions", () => {
  test("one starts with what commits after it, or with the oldest event kept", async () => {
    const { events, publish } = project()
    await publish("before")

    const live = collect()
    const all = collect()
    await events.subscribe({}, live.handler)
    await events.subscribe({ from: "earliest" }, all.handler)
    await publish("after")

    await all.until(2)
    await live.until(1)
    expect(all.runs()).toEqual(["before", "after"])
    expect(live.runs()).toEqual(["after"])
  })

  test("one after a cursor starts with the next event, and an expired cursor fails at once", async () => {
    const { events, publish } = project()
    const [first] = await publish("first", "second")

    const received = collect()
    await events.subscribe({ afterCursor: first!.cursor }, received.handler)
    await received.until(1)
    expect(received.runs()).toEqual(["second"])

    const failure = await events
      .subscribe({ afterCursor: "1767225600000-0" }, received.handler)
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(StorageCursorExpiredError)
  })

  // Removal proof: make `next` of events/feed.ts read the log itself where it waits for a look.
  test("one look serves every subscription that is up to date", async () => {
    const { storage, events, publish } = project()
    const received = [collect(), collect(), collect()]
    for (const { handler } of received) await events.subscribe({}, handler)
    await publish("first")
    for (const each of received) await each.until(1)

    const read = mock(storage.events.read)
    storage.events.read = read
    await publish("second")
    for (const each of received) await each.until(2)

    expect(read).toHaveBeenCalledTimes(1)
  })

  // Removal proof: drop `await` before `waitForSubscriber` in storage/subscription.ts.
  test("a handler gets its next batch when it is done with the last, and holds up no other", async () => {
    const { events, publish } = project()
    const gate = Promise.withResolvers<void>()
    const slow = collect()
    const fast = collect()
    await events.subscribe({}, async (batch) => {
      slow.handler(batch)
      await gate.promise
    })
    await events.subscribe({}, fast.handler)

    await publish("one")
    await slow.until(1)
    await publish("two")
    await fast.until(2)
    await publish("three")
    await fast.until(3)
    expect(slow.runs()).toEqual(["one"])

    gate.resolve()
    await slow.until(3)
    expect(slow.runs()).toEqual(["one", "two", "three"])
  })

  test("a handler that throws still gets what comes next", async () => {
    const { events, publish } = project()
    const received = collect()
    await events.subscribe({}, (batch) => {
      received.handler(batch)
      throw new Error("handler failed")
    })

    await publish("one")
    await received.until(1)
    await publish("two")
    await received.until(2)
  })

  // Removal proof: leave the pages kept in `widen` of events/feed.ts; they say nothing of the type
  // the second one reads, so it misses what they cover.
  test("one that reads another type gets every event of it, its backlog included", async () => {
    const { events } = project()
    const syncs = collect()
    const schedules = collect()
    const pairs = Array.from({ length: 300 }, (_, index) => index)

    await events.subscribe({ types: ["sync.run.started"] }, syncs.handler)
    await events.append({
      events: pairs.flatMap((index) => [started(`run-${index}`), triggered(`at-${index}`)]),
    })
    await syncs.until(300)
    await events.subscribe({ types: ["schedule.triggered"], from: "earliest" }, schedules.handler)
    await schedules.until(300)
    await events.append({ events: [started("run-300"), triggered("at-300")] })
    await schedules.until(301)
    await syncs.until(301)

    expect(syncs.runs()).toEqual([...pairs, 300].map((index) => `run-${index}`))
    expect(schedules.runs()).toEqual([...pairs, 300].map((index) => `at-${index}`))
  })

  // Removal proof: drop the check of `types` after the read in `advance` of events/feed.ts.
  test("one that joins while a look reads misses nothing the look did not ask for", async () => {
    const storage = new InMemoryStorage()
    const { read } = storage.events
    let hold: (() => Promise<void>) | undefined
    const log = new Proxy(storage.events, {
      get: (target, property) => {
        if (property !== "read") return Reflect.get(target, property)
        return async (input: ReadEventsInput) => {
          await hold?.()
          return read(input)
        }
      },
    })
    const events = new DomainEventService({
      projectId: PROJECT,
      storage: { events: log, wakeups: storage.wakeups },
    })
    const syncs = collect()
    await events.subscribe({ types: ["sync.run.started"] }, syncs.handler)
    await events.append({ events: [started("one")] })
    await syncs.until(1)

    // The next look is under way when a schedule's subscription joins and its event commits.
    const looking = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    hold = () => {
      looking.resolve()
      return gate.promise
    }
    await events.append({ events: [started("two")] })
    await looking.promise
    hold = undefined
    const schedules = collect()
    await events.subscribe({ types: ["schedule.triggered"] }, schedules.handler)
    await events.append({ events: [triggered("at")] })
    gate.resolve()

    await schedules.until(1)
    await syncs.until(2)
    expect(schedules.runs()).toEqual(["at"])
  })

  // Removal proof: raise RECENT_EVENTS in events/feed.ts and answer with the pages kept without
  // looking at `since`; the events dropped from them never arrive.
  test("one far behind reads the log by itself until it has caught up", async () => {
    const { events } = project()
    const gate = Promise.withResolvers<void>()
    const slow = collect()
    const fast = collect()
    await events.subscribe({}, async (batch) => {
      slow.handler(batch)
      await gate.promise
    })
    await events.subscribe({}, fast.handler)

    for (let batch = 0; batch < 12; batch += 1) {
      await events.append({
        events: Array.from({ length: 100 }, (_, index) => started(`run-${batch * 100 + index}`)),
      })
      await fast.until((batch + 1) * 100)
    }
    gate.resolve()
    await slow.until(1_200)

    expect(slow.runs()).toEqual(Array.from({ length: 1_200 }, (_, index) => `run-${index}`))
  })

  // Removal proof: rethrow StorageCursorExpiredError as any other failure in storage/subscription.ts.
  test("one the log's retention passed is told, and goes on with the oldest event kept", async () => {
    const { storage, events, publish } = project()
    const gate = Promise.withResolvers<void>()
    const received = collect()
    const trimmed: string[] = []
    await events.subscribe(
      { onTrimmed: ({ lastTrimmedCursor }) => void trimmed.push(lastTrimmedCursor) },
      async (batch) => {
        received.handler(batch)
        await gate.promise
      }
    )

    await publish("read")
    await received.until(1)
    const [missed] = await publish("missed", "kept")
    await storage.events.trim({
      projectId: PROJECT,
      maxAgeMs: 60_000,
      maxBytes: 1,
      maxUnreadBytes: 1,
    })
    await publish("kept-too")
    gate.resolve()
    await received.until(3)

    expect(received.runs()).toEqual(["read", "kept", "kept-too"])
    expect(trimmed).toEqual([missed!.cursor])
  })

  // Removal proof: return from `deliverAll` on a failed read.
  test("one whose storage is down tries again, from where it was", async () => {
    const { storage, events, publish } = project()
    const received = collect()
    await events.subscribe({}, received.handler)
    await publish("before")
    await received.until(1)

    const { read } = storage.events
    const consoleError = console.error
    const failed = Promise.withResolvers<void>()
    console.error = () => failed.resolve()
    jest.useFakeTimers()
    try {
      storage.events.read = () => Promise.reject(new Error("storage is down"))
      await publish("while-down")
      await failed.promise
      storage.events.read = read

      jest.advanceTimersByTime(1_000)
      await received.until(2)
      expect(received.runs()).toEqual(["before", "while-down"])
    } finally {
      console.error = consoleError
    }
  })

  // Removal proof: schedule no look in `arrival` of events/feed.ts.
  test("a storage that announces nothing is read at a regular pace", async () => {
    const { storage } = project()
    const events = new DomainEventService({
      projectId: PROJECT,
      storage: { events: storage.events },
    })
    const received = collect()
    jest.useFakeTimers()
    const unsubscribe = await events.subscribe({}, received.handler)
    await turns()

    await events.append({ events: [started("one")] })
    await turns()
    expect(received.runs()).toEqual([])

    jest.advanceTimersByTime(1_000)
    await received.until(1)
    unsubscribe()
    expect(jest.getTimerCount()).toBe(0)
  })

  // Removal proof: leave the watch in `stop` of events/feed.ts.
  test("nothing watches the log once the last one has left", async () => {
    const { storage, events } = project()
    const { watch } = storage.wakeups!
    let watching = 0
    storage.wakeups!.watch = (input) => {
      const watched = watch.call(storage.wakeups, input)
      watching += 1
      return {
        ...watched,
        stop: () => {
          watching -= 1
          watched.stop()
        },
      }
    }

    const leaveFirst = await events.subscribe({}, () => {})
    const leaveLast = await events.subscribe({}, () => {})
    leaveFirst()
    expect(watching).toBe(1)
    leaveLast()
    expect(watching).toBe(0)
  })
})

function project() {
  const storage = new InMemoryStorage()
  const events = new DomainEventService({ projectId: PROJECT, storage })
  return {
    storage,
    events,
    publish: (...runIds: string[]) => events.append({ events: runIds.map(started) }),
  }
}

function started(runId: string): EventDraft {
  return {
    type: "sync.run.started",
    payload: { syncId: "orders", runId, startedAt: "2026-05-20T10:00:00.000Z" },
  }
}

function triggered(occurrenceKey: string): EventDraft {
  return {
    type: "schedule.triggered",
    payload: {
      scheduleId: "nightly",
      occurrenceAt: "2026-05-20T10:00:00.000Z",
      triggeredAt: "2026-05-20T10:00:00.000Z",
      occurrenceKey,
    },
  }
}

/** A handler that keeps what it got, and says when it has enough. */
function collect() {
  const received: StoredDomainEvent[] = []
  let arrived = Promise.withResolvers<void>()
  return {
    handler: (batch: readonly StoredDomainEvent[]) => {
      received.push(...batch)
      arrived.resolve()
      arrived = Promise.withResolvers()
    },
    until: async (count: number) => {
      while (received.length < count) await arrived.promise
    },
    runs: () =>
      received.map((event) => {
        if (event.type === "sync.run.started") return event.payload.runId
        return event.type === "schedule.triggered" ? event.payload.occurrenceKey : event.type
      }),
  }
}

/** Lets queued work run: what should not happen has had its chance. */
async function turns(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}
