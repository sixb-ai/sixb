import { describe, expect, test } from "bun:test"
import { operationalStatus } from "../src/maintenance/status"
import type { MaintenanceHeartbeatRecord } from "../src/storage"

const NOW = new Date("2026-11-07T12:00:00.000Z")

function heartbeat(
  overrides: Partial<MaintenanceHeartbeatRecord> = {}
): MaintenanceHeartbeatRecord {
  return {
    projectId: "project",
    owner: "orchestrator",
    beatAt: NOW,
    everyMs: 30_000,
    passes: [
      {
        id: "ontology",
        lastSucceededAt: new Date(NOW.getTime() - 1_000),
        consecutiveFailures: 0,
      },
    ],
    ...overrides,
  }
}

function statusOf(input: Partial<Omit<Parameters<typeof operationalStatus>[0], "now">>) {
  return operationalStatus({
    heartbeats: [],
    lag: null,
    now: NOW,
    ...input,
  })
}

describe("operationalStatus", () => {
  test("a recent beat with every pass healthy is ok, dates as text", () => {
    expect(statusOf({ heartbeats: [heartbeat()] })).toEqual({
      status: "ok",
      maintenance: {
        owner: "orchestrator",
        beatAt: NOW.toISOString(),
        stale: false,
        passes: [
          {
            id: "ontology",
            lastSucceededAt: "2026-11-07T11:59:59.000Z",
            consecutiveFailures: 0,
          },
        ],
      },
      events: null,
    })
  })

  // Reproduce: leave `late` out of the status; work that events start falls behind and nothing says.
  test.each([
    { waited: 5 * 60_000, status: "ok", late: false },
    { waited: 5 * 60_000 + 1, status: "degraded", late: true },
  ] as const)("an event that waited $waited ms for the orchestrator is $status", (expected) => {
    const since = new Date(NOW.getTime() - expected.waited)

    expect(
      statusOf({
        heartbeats: [heartbeat()],
        lag: { lane: "sync:a", events: 12, since, missed: false },
      })
    ).toMatchObject({
      status: expected.status,
      events: { target: "sync:a", behind: 12, since: since.toISOString(), late: expected.late },
    })
  })

  test("an orchestrator that read everything is not late", () => {
    const lag = { lane: "sync:a", events: 0, since: null, missed: false }
    expect(statusOf({ heartbeats: [heartbeat()], lag })).toMatchObject({
      status: "ok",
      events: { behind: 0, since: null, missed: false, late: false },
    })
  })

  // Reproduce: leave `missed` out of `late`; a project that lost events reads as up to date.
  test("an orchestrator whose events are gone is late, with nothing left to read", () => {
    const lag = { lane: "sync:a", events: 0, since: null, missed: true }
    expect(statusOf({ heartbeats: [heartbeat()], lag })).toMatchObject({
      status: "degraded",
      events: { behind: 0, missed: true, late: true },
    })
  })

  test("says so when no loop ever beat, rather than claiming ok", () => {
    expect(statusOf({ heartbeats: [] })).toMatchObject({
      status: "unknown",
      maintenance: { owner: null, beatAt: null, stale: false, passes: [] },
    })
  })

  test.each([
    { ageMs: 60_000, status: "ok", stale: false },
    { ageMs: 60_001, status: "degraded", stale: true },
  ])("a beat $ageMs ms old is $status", ({ ageMs, status, stale }) => {
    const beatAt = new Date(NOW.getTime() - ageMs)

    expect(statusOf({ heartbeats: [heartbeat({ beatAt })] })).toMatchObject({
      status,
      maintenance: { stale },
    })
  })

  test("reads staleness from the interval the loop wrote", () => {
    const beatAt = new Date(NOW.getTime() - 100_000)

    expect(statusOf({ heartbeats: [heartbeat({ beatAt, everyMs: 60_000 })] }).status).toBe("ok")
  })

  test.each([
    { failures: 1, status: "ok" },
    { failures: 2, status: "degraded" },
  ])("a pass that failed $failures time(s) in a row is $status", ({ failures, status }) => {
    const passes = [{ id: "cron", lastSucceededAt: null, consecutiveFailures: failures }]

    expect(statusOf({ heartbeats: [heartbeat({ passes })] }).status).toBe(status)
  })

  // Reproduce: pick the newest beat in `operationalStatus`; the embedded loop reports `ok`.
  test("an embedded loop cannot speak for a dead orchestrator", () => {
    const dead = heartbeat({ beatAt: new Date(NOW.getTime() - 60_001) })
    const embedded = heartbeat({ owner: "embedded" })

    expect(statusOf({ heartbeats: [embedded, dead] })).toMatchObject({
      status: "degraded",
      maintenance: { owner: "orchestrator", stale: true },
    })
  })

  test("an embedded loop answers when no orchestrator ever beat", () => {
    expect(statusOf({ heartbeats: [heartbeat({ owner: "embedded" })] })).toMatchObject({
      status: "ok",
      maintenance: { owner: "embedded" },
    })
  })
})
