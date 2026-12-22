import { describe, expect, test } from "bun:test"
import {
  type EventLogEntry,
  type EventLogPage,
  type ReadEventsInput,
  type Storage,
  StorageCursorExpiredError,
} from "../storage"

export type EventLogStorageContractStorage = Pick<Storage, "events" | "transaction">

export interface EventLogStorageContractSuiteOptions<
  TStorage extends EventLogStorageContractStorage,
> {
  /** Returns an isolated storage for every test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
  /**
   * Moves the log's clock on by `ms`. A log on a clock the test cannot move, such as the
   * database's, moves back by `ms` the time of every event it holds instead.
   */
  readonly elapse: (storage: TStorage, ms: number) => void | Promise<void>
}

const projectId = "events-contract"
const MINUTE = 60_000
const NO_LIMIT = {
  maxAgeMs: 60 * MINUTE,
  maxBytes: Number.MAX_SAFE_INTEGER,
  maxUnreadBytes: Number.MAX_SAFE_INTEGER,
}

/**
 * Provider-neutral contract for the event log: events written with the change that caused them, in
 * one order, read from a cursor. What only concurrent transactions show belongs to the provider
 * that runs several at once.
 */
export function runEventLogStorageContractSuite<TStorage extends EventLogStorageContractStorage>(
  label: string,
  options: EventLogStorageContractSuiteOptions<TStorage>
): void {
  const withStorage = async (body: (storage: TStorage) => Promise<void>): Promise<void> => {
    const storage = await options.createStorage()
    try {
      await body(storage)
    } finally {
      await options.cleanup?.(storage)
    }
  }

  const append = (storage: TStorage, events: readonly EventLogEntry[], project = projectId) =>
    storage.events.append({ projectId: project, events })

  const read = (storage: TStorage, input: Partial<ReadEventsInput> = {}) =>
    storage.events.read({ projectId, limit: 100, ...input })

  describe(`${label} event log contract`, () => {
    describe("append", () => {
      test("returns each event as readers receive it, where the log holds it", () =>
        withStorage(async (storage) => {
          const appended = await append(storage, [
            event("a", {
              event: { quote: 'é"\\', nul: "\u0000", list: [1, null, { deep: true }] },
            }),
            event("b", { key: "Order:2", idempotencyKey: "b-once" }),
          ])

          expect(appended).toMatchObject([
            { type: "a", key: "Order:1", event: { quote: 'é"\\', nul: "\u0000" } },
            { type: "b", key: "Order:2", idempotencyKey: "b-once" },
          ])
          expect((await read(storage)).events).toEqual([...appended])
        }))

      test("nothing to append changes nothing", () =>
        withStorage(async (storage) => {
          expect(await append(storage, [])).toEqual([])
          await storage.transaction((tx) => tx.events.append({ projectId, events: [] }))

          expect((await read(storage)).events).toEqual([])
        }))

      // Reproduce: let a transaction's append write outside it; the rolled back event is read.
      test("a transaction's events exist once it commits, and never when it rolls back", () =>
        withStorage(async (storage) => {
          await storage
            .transaction(async (tx) => {
              await tx.events.append({ projectId, events: [event("rolled-back")] })
              throw new Error("rolled back")
            })
            .catch(() => undefined)
          await storage.transaction(async (tx) => {
            await tx.events.append({ projectId, events: [event("first"), event("second")] })
            await tx.events.append({ projectId, events: [event("third")] })
          })

          expect(typesOf(await read(storage))).toEqual(["first", "second", "third"])
        }))

      // Reproduce: drop the idempotency key on its way to the log; the event is there twice.
      test("a key keeps one event, and a repeat returns the first", () =>
        withStorage(async (storage) => {
          const [first] = await append(storage, [event("once", { idempotencyKey: "k" })])
          const repeated = await append(storage, [
            event("before"),
            event("repeat", { idempotencyKey: "k" }),
            event("after"),
          ])
          await storage.transaction((tx) =>
            tx.events.append({
              projectId,
              events: [event("repeat", { idempotencyKey: "k" }), event("last")],
            })
          )

          expect(repeated.map(({ type }) => type)).toEqual(["before", "once", "after"])
          expect(repeated[1]).toEqual(first!)
          expect(typesOf(await read(storage))).toEqual(["once", "before", "after", "last"])
        }))

      test("a key repeated in one append keeps its first event", () =>
        withStorage(async (storage) => {
          const [first, second] = await append(storage, [
            event("once", { idempotencyKey: "k" }),
            event("repeat", { idempotencyKey: "k" }),
          ])

          expect(second).toEqual(first!)
          expect(typesOf(await read(storage))).toEqual(["once"])
        }))

      test("a key belongs to one project, and is free again once its event is trimmed", () =>
        withStorage(async (storage) => {
          const once = event("once", { idempotencyKey: "k" })
          await append(storage, [once])
          await append(storage, [once], "other-project")
          expect((await read(storage, { projectId: "other-project" })).events).toHaveLength(1)

          await storage.events.trim({ projectId, ...NO_LIMIT, maxBytes: 0 })
          await append(storage, [once])

          expect((await read(storage)).events).toHaveLength(1)
        }))
    })

    describe("read", () => {
      test("pages follow one another, through transactions of many events and of one", () =>
        withStorage(async (storage) => {
          await append(storage, [event("1")])
          await append(storage, [event("2"), event("3"), event("4"), event("5")])
          await append(storage, [event("6")])
          await append(storage, [event("7")])

          const pages = await readAll(storage, { limit: 3 })

          expect(pages.map(typesOf)).toEqual([["1", "2", "3"], ["4", "5", "6"], ["7"]])
          expect(pages.map(({ hasMore }) => hasMore)).toEqual([true, true, false])
        }))

      test("every event is after the one before it, and a cursor continues from any of them", () =>
        withStorage(async (storage) => {
          await append(storage, [event("1"), event("2"), event("3")])
          await append(storage, [event("4")])
          const { events } = await read(storage)

          for (const [index, { cursor }] of events.entries()) {
            const rest = events.slice(index + 1).map(({ type }) => type)
            expect(typesOf(await read(storage, { after: cursor }))).toEqual(rest)
          }
        }))

      test("a project reads its own events", () =>
        withStorage(async (storage) => {
          await append(storage, [event("mine")])
          await append(storage, [event("theirs")], "other-project")

          expect(typesOf(await read(storage))).toEqual(["mine"])
        }))

      test("the end is there before any event, and reading after it gives what comes next", () =>
        withStorage(async (storage) => {
          const empty = await storage.events.end({ projectId })
          await append(storage, [event("1"), event("2")])
          const end = await storage.events.end({ projectId })
          await append(storage, [event("3")])

          expect(typesOf(await read(storage, { after: empty }))).toEqual(["1", "2", "3"])
          expect(typesOf(await read(storage, { after: end }))).toEqual(["3"])
        }))

      // Reproduce: return the last matching event's cursor. A reader of a rare type then reads the
      // same events again at each look, and falls behind the log's trim.
      test("a page of some types moves past what does not match", () =>
        withStorage(async (storage) => {
          await append(storage, [
            event("rare"),
            ...Array.from({ length: 20 }, () => event("common")),
          ])

          const page = await read(storage, { types: ["rare"], limit: 5 })
          const next = await read(storage, { types: ["rare"], after: page.cursor })
          const none = await read(storage, { types: [] })

          expect(typesOf(page)).toEqual(["rare"])
          expect(page).toMatchObject({
            hasMore: false,
            cursor: await storage.events.end({ projectId }),
          })
          expect(next).toEqual({ events: [], cursor: page.cursor, hasMore: false })
          expect(none).toEqual({ events: [], cursor: page.cursor, hasMore: false })
        }))

      test("a page of some types holds no more than its limit, and leaves the next match", () =>
        withStorage(async (storage) => {
          await append(
            storage,
            Array.from({ length: 12 }, (_, index) =>
              event(index % 3 === 0 ? "wanted" : "other", { event: { index } })
            )
          )

          const pages = await readAll(storage, { types: ["wanted"], limit: 2 })

          expect(pages.flatMap(({ events }) => events.map(({ event }) => event.index))).toEqual([
            0, 3, 6, 9,
          ])
          expect(pages[0]?.events).toHaveLength(2)
          expect(pages[0]?.hasMore).toBe(true)
        }))
    })

    describe("lastBefore", () => {
      test("finds the newest event of a key and types before a cursor", () =>
        withStorage(async (storage) => {
          const [, second, , , last] = await append(storage, [
            event("created"),
            event("updated"),
            event("viewed"),
            event("updated", { key: "Order:2" }),
            event("updated"),
          ])
          const types = ["created", "updated"]
          const before = (cursor: string, key = "Order:1") =>
            storage.events.lastBefore({ projectId, key, types, before: cursor })

          expect(await before(last!.cursor)).toEqual(second!)
          expect((await before(second!.cursor))?.type).toBe("created")
          expect(await before(second!.cursor, "Order:2")).toBeNull()
          expect(await before(await storage.events.end({ projectId }))).toEqual(second!)
        }))
    })

    describe("trim", () => {
      test("forgets events past an age", () =>
        withStorage(async (storage) => {
          await append(storage, [event("old"), event("old")])
          await options.elapse(storage, 2 * MINUTE)
          await append(storage, [event("new")])

          const trim = { projectId, ...NO_LIMIT, maxAgeMs: MINUTE }
          expect(await storage.events.trim(trim)).toBe(2)
          expect(await storage.events.trim(trim)).toBe(0)
          expect(typesOf(await read(storage))).toEqual(["new"])
        }))

      const event100 = (type: string) => event(type, { event: { fill: "x".repeat(89) } })

      test("keeps the newest events a size allows", () =>
        withStorage(async (storage) => {
          for (const type of ["1", "2", "3", "4"]) await append(storage, [event100(type)])

          expect(await storage.events.trim({ projectId, ...NO_LIMIT, maxBytes: 200 })).toBe(2)
          expect(typesOf(await read(storage))).toEqual(["3", "4"])
        }))

      // Reproduce: trim by `maxBytes` whatever was read, and the lane that is behind loses "2" and
      // "3"; ask only the first lane, or only one of the readers, and it loses them as well.
      test("keeps past that size what one lane of any reader has not read", () =>
        withStorage(async (storage) => {
          const { readers } = storage.events
          await readers.open({ projectId, reader: "one", lanes: ["ahead", "behind"] })
          await readers.open({ projectId, reader: "other", lanes: ["ahead"] })
          const appended = []
          for (const type of ["1", "2", "3", "4", "5"]) {
            appended.push(...(await append(storage, [event100(type)])))
          }
          const [first, , , fourth] = appended.map(({ cursor }) => cursor)
          await readers.advance({
            projectId,
            reader: "one",
            places: new Map([
              ["ahead", fourth!],
              ["behind", first!],
            ]),
          })
          await readers.advance({
            projectId,
            reader: "other",
            places: new Map([["ahead", fourth!]]),
          })
          const trim = { projectId, ...NO_LIMIT, maxBytes: 100 }

          expect(await storage.events.trim(trim)).toBe(1)
          expect(typesOf(await read(storage))).toEqual(["2", "3", "4", "5"])

          await readers.advance({
            projectId,
            reader: "one",
            places: new Map([["behind", fourth!]]),
          })
          expect(await storage.events.trim(trim)).toBe(3)
          expect(typesOf(await read(storage))).toEqual(["5"])
        }))

      // Reproduce: leave out `maxUnreadBytes`, or the age, for events that were not read.
      test("forgets what was not read past the larger size, or the age", () =>
        withStorage(async (storage) => {
          await storage.events.readers.open({ projectId, reader: "one", lanes: ["behind"] })
          for (const type of ["1", "2", "3"]) await append(storage, [event100(type)])

          const bySize = { projectId, ...NO_LIMIT, maxBytes: 0, maxUnreadBytes: 200 }
          expect(await storage.events.trim(bySize)).toBe(1)
          expect(typesOf(await read(storage))).toEqual(["2", "3"])

          await options.elapse(storage, 2 * MINUTE)
          expect(await storage.events.trim({ projectId, ...NO_LIMIT, maxAgeMs: MINUTE })).toBe(2)
        }))

      // Reproduce: read on from the oldest event left; the reader never knows it missed some.
      test("a cursor whose next event was trimmed has expired; the last one trimmed has not", () =>
        withStorage(async (storage) => {
          const empty = await storage.events.end({ projectId })
          const [first] = await append(storage, [event("1")])
          const [second] = await append(storage, [event("2")])
          await options.elapse(storage, 2 * MINUTE)
          await append(storage, [event("3")])
          await storage.events.trim({ projectId, ...NO_LIMIT, maxAgeMs: MINUTE })

          expect(await failure(read(storage, { after: empty }))).toBeInstanceOf(
            StorageCursorExpiredError
          )
          expect(await failure(read(storage, { after: first!.cursor }))).toBeInstanceOf(
            StorageCursorExpiredError
          )
          expect(typesOf(await read(storage, { after: second!.cursor }))).toEqual(["3"])
        }))

      test("a log trimmed to nothing still ends where it did", () =>
        withStorage(async (storage) => {
          const [last] = await append(storage, [event("1")])
          await storage.events.trim({ projectId, ...NO_LIMIT, maxBytes: 0 })
          await options.elapse(storage, 2 * MINUTE)
          await storage.events.trim({ projectId, ...NO_LIMIT, maxAgeMs: MINUTE })

          const end = await storage.events.end({ projectId })
          expect(end).toBe(last!.cursor)

          await append(storage, [event("2")])
          expect(typesOf(await read(storage, { after: end }))).toEqual(["2"])
        }))

      test("a cursor of another log, or of another format, has expired", () =>
        withStorage(async (storage) => {
          await append(storage, [event("1")])
          const end = await storage.events.end({ projectId })
          const further = end.replace(/^(\w+)\.(\d+)/, (_, version, position) => {
            return `${version}.${Number(position) + 1_000}`
          })

          for (const after of [further, "1700000000000-0", "42", "", `${end}.7`, "e1.x"]) {
            expect(await failure(read(storage, { after }))).toBeInstanceOf(
              StorageCursorExpiredError
            )
          }
        }))
    })

    describe("readers", () => {
      const reader = { projectId, reader: "orchestrator" }

      const open = (storage: TStorage, ...lanes: readonly string[]) =>
        storage.events.readers.open({ ...reader, lanes })

      const advance = (storage: TStorage, places: Readonly<Record<string, string>>) =>
        storage.events.readers.advance({ ...reader, places: new Map(Object.entries(places)) })

      test("a new lane starts at the end of the log, and one that is there goes on", () =>
        withStorage(async (storage) => {
          const [first] = await append(storage, [event("1")])
          const opened = await open(storage, "a", "b")
          const [second] = await append(storage, [event("2")])
          await advance(storage, { a: second!.cursor })
          const [third] = await append(storage, [event("3")])

          expect(opened).toEqual(
            new Map([
              ["a", first!.cursor],
              ["b", first!.cursor],
            ])
          )
          expect(await open(storage, "a", "b", "c")).toEqual(
            new Map([
              ["a", second!.cursor],
              ["b", first!.cursor],
              ["c", third!.cursor],
            ])
          )
        }))

      // Reproduce: advance every lane to the furthest place, or let an earlier cursor move one back.
      test("each lane keeps its own furthest place, apart from another reader's and project's", () =>
        withStorage(async (storage) => {
          const { readers } = storage.events
          const others = [
            { projectId, reader: "other", lanes: ["a"] },
            { projectId: "other-project", reader: "orchestrator", lanes: ["a"] },
          ]
          const [start] = (await open(storage, "a", "b")).values()
          for (const other of others) await readers.open(other)

          const [first, second] = await append(storage, [event("1"), event("2")])
          await advance(storage, { a: second!.cursor, b: first!.cursor })
          await advance(storage, { a: first!.cursor })

          expect(await open(storage, "a", "b")).toEqual(
            new Map([
              ["a", second!.cursor],
              ["b", first!.cursor],
            ])
          )
          for (const other of others) {
            expect(await readers.open(other)).toEqual(new Map([["a", start!]]))
          }
        }))

      // Reproduce: insert the lane in `advance` when it is not there. The orchestrator of the last
      // release, still stopping, brings back a target the new one no longer has: nobody reads it,
      // and the log keeps every event for it.
      test("a lane that is no longer opened is forgotten, and stays so", () =>
        withStorage(async (storage) => {
          await open(storage, "kept", "gone")
          const [, last] = await append(storage, [event("1"), event("2")])
          await open(storage, "kept")
          await advance(storage, { kept: last!.cursor, gone: last!.cursor })

          expect(await storage.events.readers.lag(reader)).toMatchObject({
            lane: "kept",
            events: 0,
          })
          await append(storage, [event("3")])
          expect((await open(storage, "gone")).get("gone")).toBe(
            await storage.events.end({ projectId })
          )
        }))

      test("a reader without lanes has no lag", () =>
        withStorage(async (storage) => {
          const { readers } = storage.events
          await append(storage, [event("1")])
          expect(await readers.lag(reader)).toBeNull()

          await open(storage, "a")
          expect(await readers.lag(reader)).not.toBeNull()

          await open(storage)
          expect(await readers.lag(reader)).toBeNull()
        }))

      // Reproduce: read the lag of the lane furthest ahead.
      test("its lag is what the lane furthest behind has left to read, and since when", () =>
        withStorage(async (storage) => {
          await open(storage, "ahead", "behind")
          const [first, second] = await append(storage, [event("1"), event("2"), event("3")])
          await advance(storage, { ahead: second!.cursor, behind: first!.cursor })
          await append(storage, [event("4")])

          expect(await storage.events.readers.lag(reader)).toEqual({
            lane: "behind",
            events: 3,
            since: expect.any(Date),
            missed: false,
          })

          const end = await storage.events.end({ projectId })
          await advance(storage, { ahead: end, behind: end })
          expect(await storage.events.readers.lag(reader)).toEqual({
            lane: expect.any(String),
            events: 0,
            since: null,
            missed: false,
          })
        }))

      // Reproduce: leave `missed` out. A reader whose events are gone seems to have read them all.
      test("its lag says when the log forgot what it had not read, until it reads on", () =>
        withStorage(async (storage) => {
          await open(storage, "in time", "late")
          const [first, , third] = await append(storage, [event("1"), event("2"), event("3")])
          await append(storage, [event("4")])
          await advance(storage, { "in time": third!.cursor, late: first!.cursor })
          await storage.events.trim({ projectId, ...NO_LIMIT, maxBytes: 1, maxUnreadBytes: 1 })

          expect(await storage.events.readers.lag(reader)).toMatchObject({
            lane: "late",
            events: 1,
            missed: true,
          })

          const { cursor } = await read(storage)
          await advance(storage, { late: cursor })
          expect(await storage.events.readers.lag(reader)).toMatchObject({
            lane: "in time",
            events: 1,
            missed: false,
          })
        }))
    })
  })

  async function readAll(
    storage: TStorage,
    input: Partial<ReadEventsInput>
  ): Promise<readonly EventLogPage[]> {
    const pages: EventLogPage[] = []
    for (let after = input.after; ; after = pages.at(-1)?.cursor) {
      const page = await read(storage, { ...input, ...(after === undefined ? {} : { after }) })
      pages.push(page)
      if (!page.hasMore) return pages
    }
  }
}

function event(type: string, entry: Partial<EventLogEntry> = {}): EventLogEntry {
  return { type, key: "Order:1", event: { type }, ...entry }
}

function typesOf(page: EventLogPage): readonly string[] {
  return page.events.map(({ type }) => type)
}

function failure(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    () => undefined,
    (error: unknown) => error
  )
}
