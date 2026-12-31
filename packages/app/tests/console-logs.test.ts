import { describe, expect, test } from "bun:test"
import type { LogsBuilder, LogsReadOptions, LogsTailOptions, SixbLogLine } from "@sixb/client/logs"
import {
  groupFields,
  groupLines,
  lineError,
  lineId,
  parseLineId,
} from "../src/pages/console/run-logs/lines"
import { logBars } from "../src/pages/console/run-logs/log-day"
import { createLogWindow, linesAround } from "../src/pages/console/run-logs/log-window"

const START = Date.parse("2026-12-30T12:00:00.000Z")

function line(place: number, change: Partial<SixbLogLine> = {}, runId = `run_${place}`) {
  return {
    level: "info",
    message: "Mailbox read.",
    at: new Date(START + place * 1000).toISOString(),
    context: { run: { kind: "sync", id: runId } },
    ...change,
    cursor: `l1.${place}`,
  } satisfies SixbLogLine
}

describe("rows of log lines", () => {
  test("hold what one run said over and over, and name each run once", () => {
    const read = [line(5, {}, "a"), line(4, {}, "a"), line(3, { message: "Began." }, "a"), line(2)]
    const groups = groupLines(read, "newest first")

    expect(groups.map(({ lines, newRun }) => [lines.length, newRun])).toEqual([
      [2, true],
      [1, false],
      [1, true],
    ])
    // A row keeps its key as the run writes the same again.
    const grown = groupLines([line(6, {}, "a"), ...read], "newest first")
    expect(grown[0]?.key).toBe(groups[0]?.key ?? "")
  })

  // The list draws a row again only when it is another object.
  test("stay the same object while a new line leaves them as they are", () => {
    const read = [line(5, {}, "a"), line(4, {}, "a"), line(3), line(2)]
    const groups = groupLines(read, "newest first")

    const [repeated, ...others] = groupLines([line(6, {}, "a"), ...read], "newest first", groups)
    expect(repeated?.lines).toHaveLength(3)
    expect(others.map((group, index) => group === groups[index + 1])).toEqual([true, true])
    // The oldest line on the page names its run, until one before it does.
    const older = groupLines(
      [...read, line(1, { message: "Began." }, "run_2")],
      "newest first",
      groups
    )
    expect(older.slice(0, 3).map((group, index) => group === groups[index])).toEqual([
      true,
      true,
      true,
    ])
  })

  test("say what their lines share and how the others differ, and leave out what is zero", () => {
    const fields = (mailbox: string, kept: number) => ({
      fields: { mailbox, kept, pages: 1, skipped: 0, limited: false, note: "" },
    })
    expect(
      groupFields([
        line(3, fields("ada", 4)),
        line(2, fields("grace", 1)),
        line(1, fields("ada", 2)),
      ])
    ).toEqual([
      { name: "mailbox", value: "ada +1" },
      { name: "kept", value: "1–4" },
      { name: "pages", value: "1" },
    ])
  })

  test("read an error's stack as calls and places, and keep a field that only shares its name", () => {
    const failed = line(1, {
      message: "Token revoked",
      fields: {
        error: {
          name: "ApiError",
          code: "sync.execution_failed",
          stack:
            "ApiError: Token revoked\n    at async list (/srv/app/syncs/bank/list.ts:31:20)\n    at /srv/app/run.ts:4:1",
        },
      },
    })
    expect(lineError(failed)).toEqual({
      name: "ApiError",
      code: "sync.execution_failed",
      message: undefined,
      stack: [
        { call: "list", place: "syncs/bank/list.ts:31", path: "/srv/app/syncs/bank/list.ts:31" },
        { call: undefined, place: "srv/app/run.ts:4", path: "/srv/app/run.ts:4" },
      ],
    })
    expect(groupFields([failed])).toEqual([])

    const own = line(2, { fields: { error: "529 overloaded" } })
    expect(lineError(own)).toBeUndefined()
    expect(groupFields([own])).toEqual([{ name: "error", value: "529 overloaded" }])
  })

  test("have an address, whatever their run is called", () => {
    const addressed = line(12, {}, "nightly:2026-12-30")
    expect(parseLineId(lineId(addressed))).toEqual({
      kind: "sync",
      runId: "nightly:2026-12-30",
      cursor: "l1.12",
    })
    expect(parseLineId("not an address")).toBeUndefined()
  })
})

test("a day's bars count by quarter hour, and only the level that is shown", () => {
  const day = {
    from: "2026-12-29T12:00:00.000Z",
    to: "2026-12-30T12:00:00.000Z",
    counts: [
      { from: "2026-12-29T12:15:00.000Z", level: "info" as const, lines: 5 },
      { from: "2026-12-29T12:15:00.000Z", level: "error" as const, lines: 2 },
    ],
  }
  expect(logBars(day, undefined)).toHaveLength(96)
  expect(logBars(day, undefined)[1]).toEqual({ lines: 7, warn: 0, error: 2 })
  expect(logBars(day, "error")[1]).toEqual({ lines: 2, warn: 0, error: 2 })
})

/** Logs of `count` lines, a second apart, whose stream sends what `write` is given. */
function logsOf(count: number) {
  const stored = Array.from({ length: count }, (_, place) => line(place + 1))
  const listeners = new Map<(line: SixbLogLine) => void, string | undefined>()
  const place = (cursor: string | undefined) => Number(cursor?.split(".")[1])
  const within =
    ({ from, to }: LogsReadOptions) =>
    (candidate: SixbLogLine) =>
      (!from || candidate.at >= from.toISOString()) && (!to || candidate.at < to.toISOString())

  const builder: LogsBuilder = {
    ir: {},
    level: () => builder,
    levels: () => builder,
    search: () => builder,
    subscribe: (handler, options) => {
      listeners.set(handler, options?.afterCursor)
      options?.onStateChange?.({ connected: true, reconnecting: false, error: null })
      return () => listeners.delete(handler)
    },
    tail: async ({ beforeCursor, limit = 200, ...time }: LogsTailOptions = {}) => {
      const found = stored
        .filter(within(time))
        .filter(({ cursor }) => !beforeCursor || place(cursor) < place(beforeCursor))
      return { lines: found.slice(-limit), hasMore: found.length > limit }
    },
    read: async ({ afterCursor, limit = 200, ...time }: LogsReadOptions = {}) => {
      const found = stored
        .filter(within(time))
        .filter(({ cursor }) => !afterCursor || place(cursor) > place(afterCursor))
      return { lines: found.slice(0, limit), hasMore: found.length > limit }
    },
  }
  return {
    builder,
    followedAfter: () => Array.from(listeners.values()),
    write() {
      const written = line(stored.length + 1)
      stored.push(written)
      for (const listener of listeners.keys()) listener(written)
    },
  }
}

describe("the lines on the page", () => {
  const settled = () => Bun.sleep(0)
  const places = (lines: readonly SixbLogLine[]) =>
    lines.map(({ cursor }) => Number(cursor.slice(3)))

  test("begin at the latest, follow it, and load what came before", async () => {
    const { builder, write } = logsOf(350)
    const store = createLogWindow(builder)
    const leave = store.open()
    await settled()
    write()
    store.loadOlder()
    await settled()

    expect(places(store.get().lines)).toEqual(
      Array.from({ length: 351 }, (_, index) => 351 - index)
    )
    expect(store.get()).toMatchObject({ connection: "live", hasOlder: false, hasNewer: false })

    leave()
    write()
    expect(store.get().lines).toHaveLength(351)
  })

  // Removal proof: follow at once in `goTo` whatever `hasNewer` is, and the line written here comes
  // in over the ones not loaded yet.
  test("go to a time, and follow again only once what came after it is loaded", async () => {
    const { builder, write, followedAfter } = logsOf(900)
    const store = createLogWindow(builder)
    store.open()
    await settled()
    store.goTo(new Date(START + 301_000))
    await settled()

    expect(store.get().target?.cursor).toBe("l1.300")
    expect(places(store.get().lines)).toEqual(
      Array.from({ length: 400 }, (_, index) => 500 - index)
    )
    expect(store.get()).toMatchObject({ hasOlder: true, hasNewer: true, connection: undefined })
    write()
    expect(places(store.get().lines)[0]).toBe(500)
    expect(followedAfter()).toEqual([])

    for (let page = 0; page < 3; page++) {
      store.loadNewer()
      await settled()
    }
    expect(places(store.get().lines)[0]).toBe(901)
    expect(followedAfter()).toEqual(["l1.901"])
    write()
    expect(places(store.get().lines)).toEqual(
      Array.from({ length: 802 }, (_, index) => 902 - index)
    )
  })

  // The list asks for newer lines only as it moves or changes: at the top, a request made while older
  // lines load is its last. Removal proof: clear `paging` after the lines are told of, not before.
  test("go on to the newer ones after older ones came first", async () => {
    const { builder, followedAfter } = logsOf(900)
    const store = createLogWindow(builder)
    store.open()
    await settled()
    store.goTo(new Date(START + 301_000))
    await settled()

    store.subscribe(store.loadNewer)
    store.loadOlder()
    store.loadNewer()
    await settled()
    expect(places(store.get().lines)).toEqual(
      Array.from({ length: 900 }, (_, index) => 900 - index)
    )
    expect(followedAfter()).toEqual(["l1.900"])
  })

  // Removal proof: drop the check that the place is still the one asked for.
  test("are those of the last place asked for, however late another's arrive", async () => {
    const { builder } = logsOf(900)
    const slow = Promise.withResolvers<void>()
    let first = true
    const store = createLogWindow({
      ...builder,
      tail: async (options) => {
        const waits = first
        first = false
        if (waits) await slow.promise
        return builder.tail(options)
      },
    })
    store.open()
    store.goTo(new Date(START + 301_000))
    await settled()
    slow.resolve()
    await settled()
    expect(store.get().target?.cursor).toBe("l1.300")
  })

  test("say why they could not be loaded, and follow nothing", async () => {
    const { builder, followedAfter } = logsOf(3)
    const refusal = new Error("Refused")
    const store = createLogWindow({ ...builder, tail: () => Promise.reject(refusal) })
    store.open()
    await settled()
    expect(store.get()).toMatchObject({ loaded: true, error: refusal, connection: "disconnected" })
    expect(followedAfter()).toEqual([])
  })

  test("are asked for again at the place that could not be loaded", async () => {
    const { builder } = logsOf(900)
    let down = false
    const store = createLogWindow({
      ...builder,
      tail: (options) => (down ? Promise.reject(new Error("Down")) : builder.tail(options)),
    })
    store.open()
    await settled()
    down = true
    store.goTo(new Date(START + 301_000))
    await settled()
    // What was there stays to read.
    expect(store.get()).toMatchObject({ connection: "disconnected", target: { cursor: "l1.900" } })
    expect(store.get().lines).toHaveLength(200)

    down = false
    store.retry()
    await settled()
    expect(store.get()).toMatchObject({ error: undefined, target: { cursor: "l1.300" } })
  })

  // Removal proof: drop the check of `KEPT_AWAY`, and the lines grow for as long as the page is open.
  test("stop growing for a reader who scrolled away, and go on from there", async () => {
    const { builder, write, followedAfter } = logsOf(1)
    const store = createLogWindow(builder)
    store.open()
    await settled()
    store.follow(false)
    for (let count = 0; count < 4_500; count++) write()
    expect(store.get().lines).toHaveLength(4_000)
    expect(store.get()).toMatchObject({ hasNewer: true, connection: undefined })
    expect(followedAfter()).toEqual([])

    for (let page = 0; page < 3; page++) {
      store.loadNewer()
      await settled()
    }
    expect(places(store.get().lines).slice(0, 2)).toEqual([4_501, 4_500])
    expect(store.get()).toMatchObject({ hasNewer: false, connection: "live" })
    store.follow(true)
    write()
    expect(store.get().lines).toHaveLength(2_000)
  })

  test("around a line are read from both sides of it, though it is gone", async () => {
    const { builder } = logsOf(100)
    const around = async (place: number) => {
      const part = await linesAround(builder, `l1.${place}`, 10)
      return { ...part, lines: places(part.lines) }
    }
    expect(await around(50)).toEqual({
      lines: [45, 46, 47, 48, 49, 50, 51, 52, 53, 54],
      moreBefore: true,
      moreAfter: true,
    })
    expect(await around(1)).toEqual({ lines: [1, 2, 3, 4, 5], moreBefore: false, moreAfter: true })
    expect((await around(400)).lines).toEqual([96, 97, 98, 99, 100])
  })
})
