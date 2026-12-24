import { afterEach, describe, expect, test } from "bun:test"
import { ProjectMarkApiError, projectmark } from "../src"
import { connect, json, recordFetch, rejection } from "./helpers"

const OPPORTUNITY = "497f6eca-6276-4993-bfeb-53cbbbba6f08"

/** Retries wait for `Retry-After` when there is one, so these tests never sleep. */
const NOW = { "retry-after": "0" }

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("authentication", () => {
  test("reads a token resolver for every request and trims what it returns", async () => {
    const tokens = ["first\n", " second "]
    const calls = recordFetch(() => json([]))

    const client = await connect({ token: () => tokens.shift() ?? "" })
    await client.opportunityStages.list()
    await client.opportunityStages.list()

    expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
      "Bearer first",
      "Bearer second",
    ])
  })

  test("fails before any request when the resolver returns nothing", async () => {
    const calls = recordFetch(() => json([]))
    const client = await connect({ token: async () => "" })

    const error = await rejection(client.opportunityStages.list())

    expect(String(error)).toContain("[SixbProjectMark] token must not be empty.")
    expect(calls).toHaveLength(0)
  })

  test("loads with an absent token, which the first call names before any request", async () => {
    const calls = recordFetch(() => json([]))

    for (const token of [undefined, "  "] as string[]) {
      const client = await connect({ token })
      const error = await rejection(client.opportunityStages.list())

      expect(String(error)).toContain("[SixbProjectMark] token must not be empty.")
    }
    expect(calls).toHaveLength(0)

    expect(() => projectmark({ token: 42 as unknown as string })).toThrow("token")
  })
})

describe("options", () => {
  test("sends requests to another base URL, with or without its trailing slash", async () => {
    const calls = recordFetch(() => json([]))

    const client = await connect({ baseUrl: "https://sandbox.projectmark.example/api/v2" })
    await client.webhooks.list()

    expect(calls[0]?.url.href).toBe("https://sandbox.projectmark.example/api/v2/crm/webhooks")
  })

  test.each([
    [{ baseUrl: "not a url" }, "baseUrl must be a valid URL"],
    [{ timeoutMs: 0 }, "timeoutMs must be an integer >= 1"],
    [{ maxRetries: -1 }, "maxRetries must be an integer >= 0"],
    [{ minDelayMs: 1.5 }, "minDelayMs must be an integer >= 0"],
  ])("refuses %o", (options, message) => {
    expect(() => projectmark({ token: "token", ...options })).toThrow(message)
  })
})

describe("errors", () => {
  test("reports ProjectMark's error name and message", async () => {
    recordFetch(() => json({ name: "NotFoundError", message: "Opportunity Not Found" }, 404))
    const client = await connect()

    const error = await rejection(client.opportunities.get(OPPORTUNITY))

    expect(error).toBeInstanceOf(ProjectMarkApiError)
    expect(error).toMatchObject({
      status: 404,
      code: "NotFoundError",
      operation: `GET crm/opportunities/${OPPORTUNITY}`,
      responseBody: { name: "NotFoundError", message: "Opportunity Not Found" },
      message: `[SixbProjectMark] GET crm/opportunities/${OPPORTUNITY} failed (HTTP 404, NotFoundError): Opportunity Not Found`,
    })
  })

  test("reports the code of an unexpected failure", async () => {
    recordFetch(() => json({ code: 500, message: "Unexpected error" }, 500))
    const client = await connect({ maxRetries: 0 })

    const error = await rejection(client.contacts.list())

    expect(error).toMatchObject({ status: 500, code: "500" })
    expect(String(error)).toContain("(HTTP 500, 500): Unexpected error")
  })

  test("reports a body that is not JSON, and keeps the query string out of the operation", async () => {
    recordFetch(() => new Response("Bad Gateway", { status: 502 }))
    const client = await connect({ maxRetries: 0 })

    const error = await rejection(client.contacts.list({ updatedAt: "2026-12-01" }))

    expect(error).toMatchObject({ status: 502, code: undefined, operation: "GET crm/contacts" })
    expect(String(error)).toContain("GET crm/contacts failed (HTTP 502): Bad Gateway")
  })

  test("rejects an answer that is not the documented shape", async () => {
    recordFetch((call) => json(call.url.pathname.endsWith("/stages/opportunity") ? {} : []))
    const client = await connect()

    expect(String(await rejection(client.opportunityStages.list()))).toContain(
      "Invalid ProjectMark response to GET crm/stages/opportunity: expected a JSON array of objects."
    )
    expect(String(await rejection(client.opportunities.get(OPPORTUNITY)))).toContain(
      `Invalid ProjectMark response to GET crm/opportunities/${OPPORTUNITY}: expected a JSON object.`
    )
  })
})

describe("retries", () => {
  test("a read is sent again after a 5xx and after a 429", async () => {
    const answers = [json({}, 503, NOW), json({}, 429, NOW), json([])]
    const calls = recordFetch((_call, index) => answers[index] as Response)

    const client = await connect()

    expect(await client.opportunities.list()).toEqual([])
    expect(calls).toHaveLength(3)
  })

  test("a read gives up after maxRetries", async () => {
    const calls = recordFetch(() => json({ code: 503, message: "Down" }, 503, NOW))
    const client = await connect({ maxRetries: 1 })

    const error = await rejection(client.opportunities.list())

    expect(error).toMatchObject({ status: 503 })
    expect(calls).toHaveLength(2)
  })

  test("a write is not sent again after a 5xx, which may have applied it", async () => {
    const calls = recordFetch(() => json({ code: 500, message: "Unexpected error" }, 500, NOW))
    const client = await connect()

    const error = await rejection(client.opportunities.update(OPPORTUNITY, { title: "Clinic" }))

    expect(error).toMatchObject({ status: 500 })
    expect(calls).toHaveLength(1)
  })

  test("a write is sent again after a 429, which refused it", async () => {
    const answers = [json({}, 429, NOW), json({ id: OPPORTUNITY })]
    const calls = recordFetch((_call, index) => answers[index] as Response)

    const client = await connect()
    await client.opportunities.update(OPPORTUNITY, { title: "Clinic" })

    expect(calls.map((call) => call.method)).toEqual(["PUT", "PUT"])
  })

  test("a 429 that asks for more than a minute is reported instead of waited for", async () => {
    const calls = recordFetch(() =>
      json({ name: "TooManyRequestsError", message: "Rate limit exceeded" }, 429, {
        "retry-after": "1800",
      })
    )
    const client = await connect()

    const error = await rejection(client.opportunities.list())

    expect(error).toMatchObject({ status: 429, retryAfterMs: 1_800_000 })
    expect(calls).toHaveLength(1)
  })
})
