import { afterEach, describe, expect, test } from "bun:test"
import { ENDPOINTS } from "./endpoints.fixture"
import { BASE_URL, connect, json, recordFetch } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("Samsara endpoints", () => {
  test.each(ENDPOINTS.map((endpoint) => [endpoint.name, endpoint] as const))(
    "%s sends the documented request and returns Samsara's result",
    async (_name, endpoint) => {
      const calls = recordFetch(() => json(endpoint.response))

      const result = await endpoint.call(await connect())

      expect(calls).toHaveLength(1)
      const [call] = calls

      expect(call?.method).toBe("GET")
      expect(call?.url.origin + call?.url.pathname).toBe(BASE_URL + endpoint.path)
      expect(Object.fromEntries(call?.url.searchParams ?? [])).toEqual(endpoint.query ?? {})
      expect(call?.headers.get("authorization")).toBe("Bearer token")
      expect(call?.headers.get("accept")).toBe("application/json")
      expect(call?.body).toBeUndefined()

      expect(result).toEqual(endpoint.result)
    }
  )

  test("every route the client offers is covered", () => {
    const covered = new Set(ENDPOINTS.map((endpoint) => endpoint.name.split(" ")[0]))

    expect([...covered].sort()).toEqual([
      "addresses.get",
      "addresses.list",
      "driverVehicleAssignments.list",
      "drivers.get",
      "drivers.list",
      "organization.get",
      "safetyEvents.list",
      "tags.list",
      "trips.list",
      "vehicleStats.history",
      "vehicleStats.snapshot",
      "vehicles.get",
      "vehicles.list",
    ])
  })
})
