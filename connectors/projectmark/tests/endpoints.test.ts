import { afterEach, describe, expect, test } from "bun:test"
import { ENDPOINTS } from "./endpoints.fixture"
import { BASE_URL, connect, json, recordFetch } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("ProjectMark endpoints", () => {
  test.each(ENDPOINTS.map((endpoint) => [endpoint.name, endpoint] as const))(
    "%s sends the documented request and returns ProjectMark's result",
    async (_name, endpoint) => {
      const calls = recordFetch(() => json(endpoint.response))

      const result = await endpoint.call(await connect())

      expect(calls).toHaveLength(1)
      const [call] = calls

      expect(call?.method).toBe(endpoint.method)
      expect(call?.url.origin + call?.url.pathname).toBe(BASE_URL + endpoint.path)
      expect(Object.fromEntries(call?.url.searchParams ?? [])).toEqual(endpoint.query ?? {})
      expect(call?.headers.get("authorization")).toBe("Bearer token")

      if (endpoint.body === undefined) {
        expect(call?.body).toBeUndefined()
      } else {
        expect(call?.headers.get("content-type")).toBe("application/json")
        expect(JSON.parse(String(call?.body))).toEqual(endpoint.body)
      }

      expect(result).toEqual(endpoint.result)
    }
  )

  test("every operation is covered once", () => {
    const names = ENDPOINTS.map((endpoint) => endpoint.name)

    expect(new Set(names).size).toBe(names.length)
    // 66 routes of ProjectMark's reference and 2 of its guides. The address routes are 2 of them,
    // and count here for each of the 4 kinds of record that have addresses.
    expect(names).toHaveLength(66 + 2 + 6)
  })
})
