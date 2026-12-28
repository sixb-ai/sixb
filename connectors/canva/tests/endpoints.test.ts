import { afterEach, describe, expect, test } from "bun:test"
import { ENDPOINTS } from "./endpoints.fixture"
import { connect, json, recordFetch } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("Canva endpoints", () => {
  test.each(ENDPOINTS.map((endpoint) => [endpoint.name, endpoint] as const))(
    "%s sends the documented request and returns Canva's result",
    async (_name, endpoint) => {
      const calls = recordFetch(() =>
        endpoint.response === undefined
          ? new Response(null, { status: 204 })
          : json(endpoint.response)
      )

      const result = await endpoint.call(await connect())

      expect(calls).toHaveLength(1)
      const [call] = calls

      expect(call?.method).toBe(endpoint.method)
      expect(call?.url.origin + call?.url.pathname).toBe(
        `https://api.canva.com/rest/v1/${endpoint.path}`
      )
      expect(Object.fromEntries(call?.url.searchParams ?? [])).toEqual(endpoint.query ?? {})
      expect(call?.headers.get("authorization")).toBe("Bearer access")

      if (endpoint.body === undefined) {
        expect(call?.body).toBeUndefined()
      } else {
        expect(call?.headers.get("content-type")).toBe("application/json")
        expect(JSON.parse(String(call?.body))).toEqual(endpoint.body)
      }

      expect(result).toEqual(endpoint.result)
    }
  )
})
