import { afterEach, describe, expect, test } from "bun:test"
import { collect, connect, json, page, recordFetch, rejection, rows } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const WINDOW = { startTime: "2026-12-08T05:00:00Z", endTime: "2026-12-15T05:00:00Z" }

function cursors(calls: { url: URL }[]): (string | null)[] {
  return calls.map((call) => call.url.searchParams.get("after"))
}

describe("listAll", () => {
  test("follows endCursor until a page has no next page", async () => {
    const answers = [page(rows(0, 2), "c1"), page(rows(2, 2), "c2"), page(rows(4, 1))]
    const calls = recordFetch((_call, index) => answers[index] as Response)

    const client = await connect()
    const records = await collect(client.vehicles.listAll({ limit: 2 }))

    expect(records.map((record) => record.id)).toEqual(["0", "1", "2", "3", "4"])
    expect(cursors(calls)).toEqual([null, "c1", "c2"])

    for (const call of calls) expect(call.url.searchParams.get("limit")).toBe("2")
  })

  test("keeps a route's own options on every page", async () => {
    const answers = [page(rows(0, 1), "c1"), page(rows(1, 1))]
    const calls = recordFetch((_call, index) => answers[index] as Response)

    const client = await connect()
    await collect(client.trips.listAll({ ids: ["1", "2"], ...WINDOW, includeAsset: true }))

    expect(calls).toHaveLength(2)
    for (const call of calls) {
      expect(call.url.searchParams.get("ids")).toBe("1,2")
      expect(call.url.searchParams.get("startTime")).toBe(WINDOW.startTime)
      expect(call.url.searchParams.get("endTime")).toBe(WINDOW.endTime)
      expect(call.url.searchParams.get("includeAsset")).toBe("true")
    }
  })

  test("starts from the cursor it is given", async () => {
    const calls = recordFetch(() => page(rows(0, 1)))

    const client = await connect()
    await collect(client.safetyEvents.listAll({ ...WINDOW, after: "resume-here" }))

    expect(cursors(calls)).toEqual(["resume-here"])
  })

  test("reads a page without pagination as the last one", async () => {
    const calls = recordFetch(() => json({ data: rows(0, 3) }))

    const client = await connect()
    const records = await collect(client.tags.listAll())

    expect(records).toHaveLength(3)
    expect(calls).toHaveLength(1)
  })

  test("reads null data as an empty page, the way Samsara answers when nothing matches", async () => {
    recordFetch(() => json({ data: null, pagination: { endCursor: "", hasNextPage: false } }))

    const client = await connect()
    const page = await client.driverVehicleAssignments.list({ filterBy: "drivers" })

    expect(page).toEqual({ data: [], pagination: { endCursor: "", hasNextPage: false } })
  })

  test("ends on an empty last page", async () => {
    const answers = [page(rows(0, 2), "c1"), page([])]
    recordFetch((_call, index) => answers[index] as Response)

    const client = await connect()

    expect(await collect(client.addresses.listAll())).toHaveLength(2)
  })

  test("stops when Samsara returns a cursor it already returned", async () => {
    recordFetch((_call, index) => page(rows(index, 1), index === 0 ? "c1" : "c1"))

    const client = await connect()
    const error = await rejection(collect(client.drivers.listAll()))

    expect(String(error)).toContain(
      "[SixbSamsara] Pagination did not advance: a page with more to come returned a cursor it had already returned."
    )
  })

  test("stops when a page with more to come has no cursor", async () => {
    recordFetch(() => json({ data: [], pagination: { endCursor: "", hasNextPage: true } }))

    const client = await connect()
    const error = await rejection(collect(client.tags.listAll()))

    expect(String(error)).toContain("returned no cursor")
  })

  test("checks its options when called, before any request", async () => {
    const calls = recordFetch(() => page([]))
    const client = await connect()

    expect(() => client.trips.listAll({ ids: [], ...WINDOW })).toThrow(
      "ids must name at least one value"
    )
    expect(calls).toHaveLength(0)
  })
})

describe("vehicleStats", () => {
  test("snapshotAll and historyAll walk their pages", async () => {
    const answers = [page(rows(0, 1), "c1"), page(rows(1, 1)), page(rows(2, 1))]
    const calls = recordFetch((_call, index) => answers[index] as Response)

    const client = await connect()
    const snapshots = await collect(client.vehicleStats.snapshotAll({ types: ["gps"] }))
    const histories = await collect(
      client.vehicleStats.historyAll({ types: ["obdEngineSeconds"], ...WINDOW })
    )

    expect(snapshots.map((record) => record.id)).toEqual(["0", "1"])
    expect(histories.map((record) => record.id)).toEqual(["2"])
    expect(calls.map((call) => call.url.pathname)).toEqual([
      "/fleet/vehicles/stats",
      "/fleet/vehicles/stats",
      "/fleet/vehicles/stats/history",
    ])
  })
})
