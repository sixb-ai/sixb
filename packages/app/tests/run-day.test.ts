import { describe, expect, test } from "bun:test"
import {
  DAY_MS,
  dayPosition,
  dayTicks,
  type DefinitionDay,
  definitionState,
  mergedRunDay,
  mergeMarks,
  type RunMark,
} from "../src/pages/console/definitions/run-day"

const at = (time: string) => `2026-10-07T${time}:00.000Z`
const now = new Date(at("12:00")).getTime()

const mark = (status: RunMark["status"], from: string, to?: string, runs = 1): RunMark => ({
  status,
  from: at(from),
  ...(to === undefined ? {} : { to: at(to) }),
  runs,
})

const day = (marks: readonly RunMark[], more: Partial<DefinitionDay> = {}): DefinitionDay => ({
  definitionId: "orders",
  total: marks.length,
  failed: 0,
  latest: { status: "succeeded", startedAt: at("08:00") },
  marks: [...marks],
  ...more,
})

describe("a definition's state", () => {
  const state = (itsDay: DefinitionDay | undefined, failing = false) =>
    definitionState(itsDay, failing, now)

  test("is late past three times its usual time, and five minutes over it", () => {
    const running = (from: string, usualMs?: number) =>
      state(day([mark("running", from)], { usualMs })).active?.late

    expect(running("11:56", 2_000)).toBe(false)
    expect(running("11:54", 2_000)).toBe(true)
    expect(running("11:20", 20 * 60_000)).toBe(false)
    expect(running("10:59", 20 * 60_000)).toBe(true)
    // Nothing says how long it usually takes.
    expect(running("06:00")).toBe(false)
  })

  test("reports the run that runs over those that wait for it", () => {
    const active = state(day([mark("queued", "11:00"), mark("running", "11:58")])).active
    expect(active).toMatchObject({ status: "running", since: new Date(at("11:58")) })
  })

  test("keeps failing while the next run is under way, and from before the day", () => {
    const failing = { since: at("09:00"), inARow: 3, runId: "run" }
    expect(state(day([mark("running", "11:58")], { failing }), true)).toMatchObject({
      failing: { since: new Date(at("09:00")) },
      active: { status: "running" },
    })
    expect(state(undefined, true)).toEqual({ failing: {} })
    expect(state(undefined)).toEqual({})
  })
})

test("runs that touch on one line are one mark, each status on its own", () => {
  expect(
    mergeMarks([
      mark("succeeded", "09:02", "09:03"),
      mark("failed", "09:01", "09:02"),
      mark("succeeded", "09:00", "09:01"),
      mark("succeeded", "09:10", "09:11"),
      mark("running", "10:30"),
      mark("running", "10:00"),
    ])
  ).toEqual([
    mark("succeeded", "09:00", "09:03", 2),
    mark("failed", "09:01", "09:02"),
    mark("succeeded", "09:10", "09:11"),
    mark("running", "10:00", undefined, 2),
  ])
})

test("a day is marked every six hours of the reader's clock", () => {
  // Off the hour, and off India's half hour, so no mark falls on the day's edge.
  const then = now + 10 * 60_000
  const ticks = dayTicks(then)

  expect(ticks).toHaveLength(4)
  for (const tick of ticks) {
    expect(tick.at.getHours() % 6).toBe(0)
    expect(tick.at.getMinutes()).toBe(0)
    expect(tick.left).toBe(dayPosition(tick.at.getTime(), then))
  }
  expect(dayPosition(then - DAY_MS - 1, then)).toBe(0)
})

test("a dataset's day is that of all that writes it", () => {
  const nightly = day([mark("succeeded", "01:00", "01:10")], {
    definitionId: "nightly",
    total: 1,
    failed: 1,
  })
  const hourly = day([mark("succeeded", "01:05", "01:20"), mark("succeeded", "09:00", "09:10")], {
    definitionId: "hourly",
    failing: { since: at("08:00"), inARow: 1, runId: "run" },
    latest: { status: "failed", startedAt: at("10:00") },
  })

  const source = { byId: new Map(), behindMs: 5, pending: false, failed: false }
  const datasets = mergedRunDay(
    [source, { ...source, failed: true }],
    [
      { id: "orders", days: [undefined, nightly] },
      { id: "unwritten", days: [undefined] },
      { id: "invoices", days: [nightly, hourly] },
    ]
  )
  expect(datasets).toMatchObject({ behindMs: 5, pending: false, failed: true })
  expect(datasets.byId.get("orders")).toEqual({ ...nightly, definitionId: "orders" })
  expect(datasets.byId.has("unwritten")).toBe(false)

  const both = datasets.byId.get("invoices")
  expect(both).toMatchObject({
    total: 3,
    failed: 1,
    failing: hourly.failing,
    latest: hourly.latest,
  })
  expect(both?.marks).toHaveLength(2)
})

test("a merged day keeps what is late, and the oldest of its failures", () => {
  const quick = day([mark("running", "11:00")], {
    definitionId: "quick",
    usualMs: 60_000,
    failing: { since: at("11:30"), inARow: 1, runId: "run" },
  })
  // It runs longer, as it always does.
  const slow = day([mark("running", "10:00")], {
    definitionId: "slow",
    usualMs: 3 * 60 * 60_000,
    failing: { since: at("02:00"), inARow: 9, runId: "run" },
  })
  const source = { byId: new Map(), behindMs: 0, pending: false, failed: false }
  const both = mergedRunDay([source], [{ id: "crm", days: [quick, slow] }]).byId.get("crm")

  expect(definitionState(both, true, now)).toEqual({
    failing: { since: new Date(at("02:00")) },
    active: { status: "running", since: new Date(at("11:00")), usualMs: 60_000, late: true },
  })
})
