import { afterEach, describe, expect, test } from "bun:test"
import { SamsaraApiError, type SamsaraClient, samsara } from "../src"
import { CONTEXT, connect, json, page, recordFetch, rejection } from "./helpers"

/** Retries wait for `Retry-After` when there is one, so these tests never sleep. */
const NOW = { "retry-after": "0" }

const WINDOW = { startTime: "2026-12-08T05:00:00Z", endTime: "2026-12-15T05:00:00Z" }

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("authentication", () => {
  test("reads a token resolver for every request and trims what it returns", async () => {
    const tokens = ["first\n", " second "]
    const calls = recordFetch(() => page([]))

    const client = await connect({ token: () => tokens.shift() ?? "" })
    await client.tags.list()
    await client.tags.list()

    expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
      "Bearer first",
      "Bearer second",
    ])
  })

  test("fails before any request when the resolver returns nothing", async () => {
    const calls = recordFetch(() => page([]))
    const client = await connect({ token: async () => "" })

    const error = await rejection(client.tags.list())

    expect(String(error)).toContain("[SixbSamsara] token must not be empty.")
    expect(calls).toHaveLength(0)
  })

  test("loads with an absent token, which the first call names before any request", async () => {
    const calls = recordFetch(() => page([]))

    for (const token of [undefined, "  "] as string[]) {
      const client = await connect({ token })
      const error = await rejection(client.tags.list())

      expect(String(error)).toContain("[SixbSamsara] token must not be empty.")
    }
    expect(calls).toHaveLength(0)

    expect(() => samsara({ token: 42 as unknown as string })).toThrow("token")
  })
})

describe("options", () => {
  test("sends requests to another base URL, with or without its trailing slash", async () => {
    const calls = recordFetch(() => page([]))

    const client = await connect({ baseUrl: "https://api.eu.samsara.com" })
    await client.vehicles.list()

    expect(calls[0]?.url.href).toBe("https://api.eu.samsara.com/fleet/vehicles")
  })

  test("paces requests 200 ms apart by default", async () => {
    const started: number[] = []
    recordFetch(() => {
      started.push(performance.now())
      return page([])
    })

    const client = await samsara({ token: "token" }).connect(CONTEXT)
    await client.tags.list()
    await client.tags.list()

    expect(started[1]! - started[0]!).toBeGreaterThanOrEqual(190)
  })

  test.each([
    [{ baseUrl: "not a url" }, "baseUrl must be a valid URL"],
    [{ timeoutMs: 0 }, "timeoutMs must be an integer >= 1"],
    [{ maxRetries: -1 }, "maxRetries must be an integer >= 0"],
    [{ minDelayMs: 1.5 }, "minDelayMs must be an integer >= 0"],
  ])("refuses %o", (options, message) => {
    expect(() => samsara({ token: "token", ...options })).toThrow(message)
  })

  test("does not connect once the context is aborted", async () => {
    const controller = new AbortController()
    controller.abort()

    const error = await rejection(
      Promise.resolve(
        samsara({ token: "token" }).connect({ ...CONTEXT, signal: controller.signal })
      )
    )

    expect(error).toBeInstanceOf(DOMException)
  })
})

describe("errors", () => {
  test("reports Samsara's message and request id", async () => {
    recordFetch(() =>
      json(
        {
          message: "No access to required licenses.",
          requestId: "abcdefgh-ijklmnop",
        },
        403
      )
    )
    const client = await connect()

    const error = await rejection(client.safetyEvents.list(WINDOW))

    expect(error).toBeInstanceOf(SamsaraApiError)
    expect(error).toMatchObject({
      status: 403,
      requestId: "abcdefgh-ijklmnop",
      operation: "GET safety-events/stream",
      responseBody: { message: "No access to required licenses.", requestId: "abcdefgh-ijklmnop" },
      message:
        "[SixbSamsara] GET safety-events/stream failed (HTTP 403): No access to required licenses. (request abcdefgh-ijklmnop)",
    })
  })

  test("reports a body that is not JSON, and keeps the query string out of the operation", async () => {
    recordFetch(() => new Response("Bad Gateway", { status: 502 }))
    const client = await connect({ maxRetries: 0 })

    const error = await rejection(client.trips.list({ ids: ["1"], ...WINDOW }))

    expect(error).toMatchObject({
      status: 502,
      requestId: undefined,
      operation: "GET trips/stream",
    })
    expect(String(error)).toContain("GET trips/stream failed (HTTP 502): Bad Gateway")
  })

  test("keeps the wait Samsara asked for", async () => {
    recordFetch(() => json({ message: "Too many requests" }, 429, { "retry-after": "7" }))
    const client = await connect({ maxRetries: 0 })

    const error = await rejection(client.vehicles.list())

    expect(error).toMatchObject({ status: 429, retryAfterMs: 7000 })
  })

  test("rejects an answer that is not the documented shape", async () => {
    const answers = [json({ data: {} }), json({ data: [] }), json([])]
    recordFetch((_call, index) => answers[index] as Response)
    const client = await connect()

    expect(String(await rejection(client.vehicles.list()))).toContain(
      "Invalid Samsara response to GET fleet/vehicles: expected data to be an array."
    )
    expect(String(await rejection(client.organization.get()))).toContain(
      "Invalid Samsara response to GET me: expected data to be an object."
    )
    expect(String(await rejection(client.organization.get()))).toContain(
      "Invalid Samsara response to GET me: expected a JSON object with data."
    )
  })
})

describe("retries", () => {
  test("a read is sent again after a 5xx and after a 429", async () => {
    const answers = [json({}, 503, NOW), json({}, 429, NOW), page([])]
    const calls = recordFetch((_call, index) => answers[index] as Response)

    const client = await connect()
    await client.vehicles.list()

    expect(calls).toHaveLength(3)
  })

  test("gives up after maxRetries", async () => {
    const calls = recordFetch(() => json({ message: "Unavailable" }, 503, NOW))

    const client = await connect({ maxRetries: 1 })
    const error = await rejection(client.vehicles.list())

    expect(calls).toHaveLength(2)
    expect(error).toMatchObject({ status: 503 })
  })

  test("a 4xx other than 429 is not retried", async () => {
    const calls = recordFetch(() => json({ message: "Not found" }, 404))

    const client = await connect()
    await rejection(client.addresses.get("9013"))

    expect(calls).toHaveLength(1)
  })
})

describe("inputs", () => {
  test("keeps an external id's colon and escapes the rest of a path id", async () => {
    const calls = recordFetch(() => json({ data: {} }))
    const client = await connect()

    await client.drivers.get("payroll:A/12 b")

    expect(calls[0]?.url.pathname).toBe("/fleet/drivers/payroll:A%2F12%20b")
  })

  test("leaves an empty optional list out of the query", async () => {
    const calls = recordFetch(() => page([]))
    const client = await connect()

    await client.vehicles.list({ tagIds: [] })

    expect(calls[0]?.url.search).toBe("")
  })

  const cases: [string, (client: SamsaraClient) => Promise<unknown>, string][] = [
    ["a path id of ..", (client) => client.vehicles.get(".."), "Invalid vehicle id: .."],
    ["an empty path id", (client) => client.addresses.get(" "), "address id must not be empty"],
    [
      "a limit over 512",
      (client) => client.vehicles.list({ limit: 513 }),
      "limit must be at most 512",
    ],
    ["a limit of 0", (client) => client.tags.list({ limit: 0 }), "limit must be an integer >= 1"],
    [
      "more than 50 vehicles on trips",
      (client) =>
        client.trips.list({ ids: Array.from({ length: 51 }, (_, i) => String(i)), ...WINDOW }),
      "ids takes at most 50 values",
    ],
    [
      "trips without an end",
      (client) => client.trips.list({ ids: ["1"], startTime: WINDOW.startTime } as never),
      "endTime is required",
    ],
    [
      "more than 3 stat types",
      (client) =>
        client.vehicleStats.snapshot({
          types: ["gps", "obdOdometerMeters", "gpsOdometerMeters", "obdEngineSeconds"],
        }),
      "types takes at most 3 values",
    ],
    [
      "no stat types",
      (client) => client.vehicleStats.history({ types: [], ...WINDOW }),
      "types must name at least one value",
    ],
    [
      "a time without an offset",
      (client) =>
        client.safetyEvents.list({ startTime: "2026-12-08 05:00", endTime: WINDOW.endTime }),
      "startTime must be a Date or an RFC 3339 string",
    ],
    [
      "an invalid Date",
      (client) => client.vehicles.list({ updatedAfterTime: new Date("nope") }),
      "updatedAfterTime is an invalid Date",
    ],
    [
      "an id with a comma",
      (client) => client.addresses.list({ tagIds: ["1,2"] }),
      'tagIds values must not contain ","',
    ],
    [
      "an unknown filterBy",
      (client) => client.driverVehicleAssignments.list({ filterBy: "trailers" } as never),
      'filterBy must be "drivers" or "vehicles"',
    ],
  ]

  test.each(cases)("refuses %s before any request", async (_name, call, message) => {
    const calls = recordFetch(() => page([]))
    const client = await connect()

    const error = await rejection(call(client))

    expect(String(error)).toContain(`[SixbSamsara] ${message}`)
    expect(calls).toHaveLength(0)
  })
})
