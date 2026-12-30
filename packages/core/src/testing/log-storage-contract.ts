import { describe, expect, test } from "bun:test"
import {
  type LogFilter,
  type LogPage,
  type LogRecord,
  type ReadLogsInput,
  type Storage,
  StorageCursorExpiredError,
  type TailLogsInput,
} from "../storage"

export type LogStorageContractStorage = Pick<Storage, "logs" | "transaction">

export interface LogStorageContractSuiteOptions<TStorage extends LogStorageContractStorage> {
  /** Returns an isolated storage for every test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
  /**
   * Moves the logs' clock on by `ms`. Logs on a clock the test cannot move, such as the database's,
   * move back by `ms` the time of every line they hold instead.
   */
  readonly elapse: (storage: TStorage, ms: number) => void | Promise<void>
}

const projectId = "logs-contract"
const MINUTE = 60_000
const NO_LIMIT = {
  maxAgeMs: 60 * MINUTE,
  maxLines: Number.MAX_SAFE_INTEGER,
  maxBytes: Number.MAX_SAFE_INTEGER,
}

/** Provider-neutral contract for what runs log: appended in one order, read either way. */
export function runLogStorageContractSuite<TStorage extends LogStorageContractStorage>(
  label: string,
  options: LogStorageContractSuiteOptions<TStorage>
): void {
  const withStorage = async (body: (storage: TStorage) => Promise<void>): Promise<void> => {
    const storage = await options.createStorage()
    try {
      await body(storage)
    } finally {
      await options.cleanup?.(storage)
    }
  }

  const append = (storage: TStorage, lines: readonly LogRecord[], project = projectId) =>
    storage.logs.append({ projectId: project, lines })

  const read = (storage: TStorage, input: Partial<ReadLogsInput> = {}) =>
    storage.logs.read({ projectId, limit: 100, ...input })

  const tail = (storage: TStorage, input: Partial<TailLogsInput> = {}) =>
    storage.logs.tail({ projectId, limit: 100, ...input })

  describe(`${label} log contract`, () => {
    test("gives lines back as they were logged, in order", () =>
      withStorage(async (storage) => {
        const line: LogRecord = {
          level: "warn",
          message: 'é"\\ \u0000',
          fields: { list: [1, null, { deep: true }] },
          at: "2026-01-01T00:00:00.000Z",
          context: { run: { kind: "sync", id: "s1" }, stepId: "extract", attempt: 2 },
        }
        await append(storage, [line, logged("second")])
        await append(storage, [logged("third")])

        const { lines, hasMore } = await read(storage)
        expect(lines[0]).toEqual({ ...line, cursor: lines[0]!.cursor })
        expect(messagesOf({ lines })).toEqual([line.message, "second", "third"])
        expect(hasMore).toBe(false)
      }))

    test("reads forwards, a page at a time, then what comes next", () =>
      withStorage(async (storage) => {
        await append(
          storage,
          ["1", "2", "3", "4", "5"].map((message) => logged(message))
        )

        const pages: string[][] = []
        let cursor: string | undefined
        for (;;) {
          const page = await read(storage, { limit: 2, ...(cursor ? { after: cursor } : {}) })
          pages.push(messagesOf(page))
          cursor = page.cursor
          if (!page.hasMore) break
        }
        expect(pages).toEqual([["1", "2"], ["3", "4"], ["5"]])
        expect(cursor).toBe(await storage.logs.end({ projectId }))

        await append(storage, [logged("6")])
        expect(messagesOf(await read(storage, { after: cursor }))).toEqual(["6"])
      }))

    test("reads backwards, a page at a time, each page oldest first", () =>
      withStorage(async (storage) => {
        await append(
          storage,
          ["1", "2", "3", "4", "5"].map((message) => logged(message))
        )

        const pages: string[][] = []
        let cursor: string | undefined
        for (;;) {
          const page = await tail(storage, { limit: 2, ...(cursor ? { before: cursor } : {}) })
          pages.push(messagesOf(page))
          cursor = page.cursor
          if (!page.hasMore) break
        }
        expect(pages).toEqual([["4", "5"], ["2", "3"], ["1"]])

        // At the oldest line there is nothing left, however much is logged since.
        await append(storage, [logged("6")])
        expect(await tail(storage, { before: cursor })).toMatchObject({ lines: [], hasMore: false })
      }))

    test("a project without a line reads as empty, from a cursor that goes on", () =>
      withStorage(async (storage) => {
        await append(storage, [logged("elsewhere")], "another-project")

        const page = await read(storage)
        expect(page).toMatchObject({ lines: [], hasMore: false })
        expect(await tail(storage)).toMatchObject({ lines: [], hasMore: false })
        await append(storage, [])
        expect(await storage.logs.end({ projectId })).toBe(page.cursor)

        await append(storage, [logged("first")])
        expect(messagesOf(await read(storage, { after: page.cursor }))).toEqual(["first"])
      }))

    test("filters by run, by kind and by level, whichever way it reads", () =>
      withStorage(async (storage) => {
        await append(storage, [
          logged("sync", { run: { kind: "sync", id: "same-id" } }),
          logged("workflow", { run: { kind: "workflow", id: "same-id" }, level: "error" }),
          logged("other", { run: { kind: "workflow", id: "w2" } }),
          logged("agent", { run: { kind: "agent", id: "a1" }, level: "error" }),
        ])

        const filters = [
          [{ run: { kind: "workflow", id: "same-id" } }, ["workflow"]],
          [{ kinds: ["sync", "workflow"] }, ["sync", "workflow", "other"]],
          [{ levels: ["error"] }, ["workflow", "agent"]],
          [{ kinds: ["workflow"], levels: ["info"] }, ["other"]],
          [{ kinds: [] }, []],
        ] as const
        for (const [filter, messages] of filters) {
          expect(messagesOf(await read(storage, filter))).toEqual([...messages])
          expect(messagesOf(await tail(storage, filter))).toEqual([...messages])
        }
      }))

    test("finds text in what a line says and in what wrote it, in any case", () =>
      withStorage(async (storage) => {
        const run = { kind: "sync", id: "syncrun_42", definitionId: "stripe-invoices" } as const
        const said: LogRecord = {
          level: "info",
          message: 'Page "3" of Zoë\'s\n100% stock_levels',
          fields: { Cursor: "ABC\\9", nested: { rows: [1042, true] } },
          at: "2026-01-01T00:00:00.000Z",
          context: { run, stepId: "Extract" },
        }
        await append(storage, [logged("another"), said, logged("Résumé stocké")])

        const found = [
          "page",
          'page "3"',
          "zoë's\n100%",
          "stock_l",
          "cursor",
          "abc\\9",
          "ROWS",
          "1042",
          "true",
          "stripe",
          "RUN_42",
          "extract",
        ]
        for (const search of found) {
          expect({ search, found: messagesOf(await read(storage, { search })) }).toEqual({
            search,
            found: [said.message],
          })
          expect(messagesOf(await tail(storage, { search }))).toEqual([said.message])
        }
        // An accent keeps its case apart in some databases.
        expect(messagesOf(await read(storage, { search: "RÉSUMÉ" }))).toEqual(["Résumé stocké"])
      }))

    // Reproduce: search the stored JSON as text. Every line holds the names it is written with.
    test("finds nothing in how a line is stored", () =>
      withStorage(async (storage) => {
        await append(storage, [logged("one", { level: "error" }), logged("two")])

        for (const search of ["message", "context", "error", "2026-01", '":"', "stock%", "t_o"]) {
          expect(messagesOf(await read(storage, { search }))).toEqual([])
        }
      }))

    // Reproduce: search only as many lines as the page has; the match before them is never read.
    test("a search goes on past the lines that only look like it", () =>
      withStorage(async (storage) => {
        // Each holds "level", but says it nowhere.
        const noise = Array.from({ length: 2_100 }, (_, index) => logged(`line ${index}`))
        await append(storage, [logged("water level"), ...noise])

        const page = await tail(storage, { search: "level", limit: 1 })
        expect(messagesOf(page)).toEqual(["water level"])
        expect(page.hasMore).toBe(false)
      }))

    test("reads from a time and up to one, whichever way it reads", () =>
      withStorage(async (storage) => {
        await append(storage, [logged("1"), logged("2")])
        await options.elapse(storage, 60 * MINUTE)
        await append(storage, [logged("3"), logged("4")])
        const between = new Date(Date.now() - 30 * MINUTE)

        expect(messagesOf(await read(storage, { from: between }))).toEqual(["3", "4"])
        expect(messagesOf(await read(storage, { to: between }))).toEqual(["1", "2"])

        const page = await tail(storage, { to: between, limit: 1 })
        expect(messagesOf(page)).toEqual(["2"])
        expect(page.hasMore).toBe(true)
        expect(messagesOf(await read(storage, { after: page.cursor }))).toEqual(["3", "4"])
      }))

    test("counts lines by the span they were stored in and their level", () =>
      withStorage(async (storage) => {
        await append(storage, [logged("too old")])
        await options.elapse(storage, 60 * MINUTE)
        await append(storage, [
          logged("page 1"),
          logged("page 2"),
          logged("page 3", { level: "error" }),
          logged("page 4", { run: { kind: "sync", id: "s1" } }),
        ])
        await append(storage, [logged("elsewhere")], "another-project")
        await options.elapse(storage, 20 * MINUTE)
        await append(storage, [logged("page 5")])

        const to = new Date(Date.now() + MINUTE)
        const from = new Date(to.getTime() - 30 * MINUTE)
        const count = async (filter: LogFilter = {}) =>
          (await storage.logs.count({ projectId, from, to, everyMs: 15 * MINUTE, ...filter })).map(
            (counted) => [
              (counted.from.getTime() - from.getTime()) / MINUTE,
              counted.level,
              counted.lines,
            ]
          )

        expect(await count()).toEqual([
          [0, "error", 1],
          [0, "info", 3],
          [15, "info", 1],
        ])
        expect(await count({ kinds: ["sync"] })).toEqual([[0, "info", 1]])
        expect(await count({ search: "PAGE 5" })).toEqual([[15, "info", 1]])
        expect(await count({ search: "nowhere" })).toEqual([])
      }))

    // Reproduce: give a page's cursor as its last match; the lines in between are read again.
    test("a filtered page goes past the lines that do not match", () =>
      withStorage(async (storage) => {
        await append(storage, [
          logged("wanted", { level: "error" }),
          logged("noise"),
          logged("noise"),
        ])

        const page = await read(storage, { levels: ["error"] })
        expect(page.cursor).toBe(await storage.logs.end({ projectId }))
        expect(page.hasMore).toBe(false)
      }))

    test.each([
      ["age", { maxAgeMs: 5 * MINUTE }],
      ["number", { maxLines: 2 }],
      ["size", { maxBytes: JSON.stringify(logged("new-1")).length + 1 }],
    ] as const)("forgets the oldest lines past an %s", (_limit, limit) =>
      withStorage(async (storage) => {
        await append(storage, [logged("old-1"), logged("old-2"), logged("old-3")])
        await options.elapse(storage, 10 * MINUTE)
        await append(storage, [logged("new-1"), logged("new-2")])

        expect(await storage.logs.trim({ projectId, ...NO_LIMIT, ...limit })).toBe(3)
        expect(messagesOf(await read(storage))).toEqual(["new-1", "new-2"])
        expect(messagesOf(await tail(storage, { limit: 2 }))).toEqual(["new-1", "new-2"])
        expect(await storage.logs.trim({ projectId, ...NO_LIMIT, ...limit })).toBe(0)
      })
    )

    // Reproduce: read from the oldest line left when a cursor is older; the gap goes unsaid.
    test("a cursor whose next lines were trimmed has expired, either way", () =>
      withStorage(async (storage) => {
        const start = await storage.logs.end({ projectId })
        await append(storage, [logged("1"), logged("2"), logged("3")])
        const [, second] = (await read(storage)).lines
        await storage.logs.trim({ projectId, ...NO_LIMIT, maxLines: 1 })

        expect(await failure(read(storage, { after: start }))).toBeInstanceOf(
          StorageCursorExpiredError
        )
        expect(await failure(tail(storage, { before: start }))).toBeInstanceOf(
          StorageCursorExpiredError
        )
        expect(messagesOf(await read(storage, { after: second!.cursor }))).toEqual(["3"])
      }))

    test("the end stays where it was once every line is gone", () =>
      withStorage(async (storage) => {
        await append(storage, [logged("1"), logged("2")])
        const end = await storage.logs.end({ projectId })
        await storage.logs.trim({ projectId, ...NO_LIMIT, maxLines: 0 })
        expect(await storage.logs.end({ projectId })).toBe(end)

        await append(storage, [logged("3")])
        expect(messagesOf(await read(storage, { after: end }))).toEqual(["3"])
      }))

    test.each(["1234-0", "e1.1", "l1.1.1", "l1.x", "l1.999999", ""])(
      "a cursor it did not give has expired: %p",
      (cursor) =>
        withStorage(async (storage) => {
          await append(storage, [logged("1")])
          expect(await failure(read(storage, { after: cursor }))).toBeInstanceOf(
            StorageCursorExpiredError
          )
          expect(await failure(tail(storage, { before: cursor }))).toBeInstanceOf(
            StorageCursorExpiredError
          )
        })
    )

    // Reproduce: write lines in the transaction under way; the failure takes its explanation away.
    test("lines logged during a transaction stay when it rolls back", () =>
      withStorage(async (storage) => {
        const { promise: logging, resolve: log } = Promise.withResolvers<void>()
        const appended = logging.then(() => append(storage, [logged("before it failed")]))

        await storage
          .transaction(async () => {
            log()
            throw new Error("rolled back")
          })
          .catch(() => undefined)
        await appended

        expect(messagesOf(await read(storage))).toEqual(["before it failed"])
      }))
  })
}

function logged(
  message: string,
  {
    run = { kind: "workflow", id: "w1" },
    level = "info",
  }: {
    readonly run?: LogRecord["context"]["run"]
    readonly level?: LogRecord["level"]
  } = {}
): LogRecord {
  return { level, message, at: "2026-01-01T00:00:00.000Z", context: { run } }
}

function messagesOf({ lines }: Pick<LogPage, "lines">): string[] {
  return lines.map(({ message }) => message)
}

function failure(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => undefined,
    (error: unknown) => error
  )
}
