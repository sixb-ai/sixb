import { afterEach, describe, expect, test } from "bun:test"
import { ENDPOINTS } from "./endpoints.fixture"
import { connect, json, recordFetch } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("Procore endpoints", () => {
  test.each(ENDPOINTS.map((endpoint) => [endpoint.name, endpoint] as const))(
    "%s sends the documented request and returns Procore's answer",
    async (_name, endpoint) => {
      const calls = recordFetch(() =>
        endpoint.response === undefined
          ? new Response(null, { status: endpoint.status ?? 200 })
          : json(endpoint.response, endpoint.status ?? 200)
      )

      const result = await endpoint.call(await connect())

      expect(calls).toHaveLength(1)
      const [call] = calls

      expect(call?.method).toBe(endpoint.method)
      expect(call?.url.origin + call?.url.pathname).toBe(`https://api.procore.com/${endpoint.path}`)
      expect([...(call?.url.searchParams ?? [])]).toEqual(endpoint.query ?? [])
      expect(call?.headers.get("authorization")).toBe("Bearer access")
      expect(call?.headers.get("procore-company-id")).toBe(
        endpoint.companyHeader === undefined ? "7" : endpoint.companyHeader
      )

      if (endpoint.body === undefined) {
        expect(call?.body).toBeUndefined()
      } else {
        expect(call?.headers.get("content-type")).toBe("application/json")
        expect(JSON.parse(String(call?.body))).toEqual(endpoint.body)
      }

      expect(result).toEqual(endpoint.result)
    }
  )

  test("covers every method of the client", async () => {
    const procore = await connect()
    const company = procore.company(7)

    const methods = [
      ...Object.keys(procore.companies).map((name) => `companies.${name}`),
      ...(["projects", "projectStages", "projectRoles", "users"] as const).flatMap((resource) =>
        Object.keys(company[resource]).map((name) => `${resource}.${name}`)
      ),
      ...Object.entries(company.webhooks).flatMap(([name, member]) =>
        typeof member === "function"
          ? [`webhooks.${name}`]
          : Object.keys(member).map((method) => `webhooks.${name}.${method}`)
      ),
    ]

    // A listAll walks the pages of its list, and ensureHook chains several endpoints: their own
    // tests cover them.
    const covered = new Set(ENDPOINTS.map((endpoint) => endpoint.name.split(" ")[0]))
    const missing = methods.filter(
      (name) => !name.endsWith(".listAll") && name !== "webhooks.ensureHook" && !covered.has(name)
    )

    expect(missing).toEqual([])
  })
})
