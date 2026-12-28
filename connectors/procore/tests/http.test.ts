import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { ProcoreApiError } from "../src"
import { collect, connect, json, recordFetch, rejection, runTimers, tokens } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  // A fake-timer test that times out never reaches its own cleanup.
  jest.useRealTimers()
  jest.restoreAllMocks()
})

/** Lets pending promise callbacks run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

/** Rate limit headers whose window resets `seconds` after the answer's own `Date`. */
function rateLimit(remaining: number, seconds: number): Record<string, string> {
  const now = Date.now()

  return {
    Date: new Date(now).toUTCString(),
    "X-Rate-Limit-Limit": "100",
    "X-Rate-Limit-Remaining": String(remaining),
    "X-Rate-Limit-Reset": String(Math.floor(now / 1000) + seconds),
  }
}

describe("Procore tokens", () => {
  test("sends a read again with a new token once Procore rejects the first", async () => {
    let issued = 0
    const invalidate = jest.fn()
    const calls = recordFetch((_call, index) =>
      index === 0 ? json({ error: "The access token is invalid" }, 401) : json([])
    )
    const procore = await connect(
      {},
      tokens(() => `access-${++issued}`, invalidate)
    )

    await procore.company(7).projectStages.list()

    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(calls.map((call) => call.headers.get("authorization"))).toEqual([
      "Bearer access-1",
      "Bearer access-2",
    ])
  })

  test("reports a rejected token on a write, without sending the write again", async () => {
    const invalidate = jest.fn()
    const calls = recordFetch(() => json({ error: "The access token is invalid" }, 401))
    const procore = await connect({}, tokens(undefined, invalidate))

    const error = await rejection(procore.company(7).projectStages.create({ name: "Warranty" }))

    expect(error).toBeInstanceOf(ProcoreApiError)
    expect(error).toMatchObject({ status: 401, detail: "The access token is invalid" })
    expect(invalidate).toHaveBeenCalledTimes(1)
    expect(calls).toHaveLength(1)
  })
})

describe("Procore rate limits", () => {
  test("waits for the window to reset after a 429, then sends the read again", async () => {
    spyOn(Math, "random").mockReturnValue(0)
    const calls = recordFetch((_call, index) =>
      index === 0 ? json({}, 429, rateLimit(0, 5)) : json([])
    )
    const procore = await connect()
    jest.useFakeTimers()

    const list = procore.company(7).projectStages.list()
    await settle()

    expect(calls).toHaveLength(1)

    await runTimers(list)

    expect(calls).toHaveLength(2)
  })

  test("waits as long as a 503 asks before sending the read again", async () => {
    const calls = recordFetch((_call, index) =>
      index === 0 ? json({}, 503, { "Retry-After": "3" }) : json([])
    )
    const procore = await connect()
    jest.useFakeTimers()

    const list = procore.company(7).projectStages.list()
    await settle()
    jest.advanceTimersByTime(2_900)
    await settle()

    expect(calls).toHaveLength(1)

    await runTimers(list)

    expect(calls).toHaveLength(2)
  })

  test("sends a write again after a 429, which Procore answers before doing anything", async () => {
    spyOn(Math, "random").mockReturnValue(0)
    const calls = recordFetch((_call, index) =>
      index === 0 ? json({}, 429, rateLimit(0, 1)) : json({ id: 3 }, 201)
    )
    const procore = await connect()
    jest.useFakeTimers()

    await runTimers(procore.company(7).projectStages.create({ name: "Warranty" }))

    expect(calls.map((call) => call.method)).toEqual(["POST", "POST"])
  })

  test("never sends a write again after a 5xx, which may have written", async () => {
    const calls = recordFetch(() => json({ message: "Internal error" }, 500))
    const procore = await connect()

    const error = await rejection(procore.company(7).projectStages.create({ name: "Warranty" }))

    expect(error).toMatchObject({ status: 500, detail: "Internal error" })
    expect(calls).toHaveLength(1)
  })

  test("sends a read again after a 5xx", async () => {
    const calls = recordFetch((_call, index) => (index === 0 ? json({}, 502) : json([])))
    const procore = await connect()
    jest.useFakeTimers()

    await runTimers(procore.company(7).projectStages.list())

    expect(calls).toHaveLength(2)
  })

  test("fails at once when the hourly limit is spent, with how long to wait", async () => {
    const calls = recordFetch(() => json({}, 429, rateLimit(0, 1800)))
    const procore = await connect()

    const error = await rejection(procore.company(7).projectStages.list())

    expect(calls).toHaveLength(1)
    expect(error).toBeInstanceOf(ProcoreApiError)
    expect((error as ProcoreApiError).retryAfterMs).toBeGreaterThan(1_790_000)
  })

  test("sends nothing more until the spent hourly window resets", async () => {
    const calls = recordFetch(() => json({}, 429, rateLimit(0, 1800)))
    const stages = (await connect()).company(7).projectStages

    await rejection(stages.list())
    const error = await rejection(stages.create({ name: "Warranty" }))

    expect(calls).toHaveLength(1)
    expect(error).toMatchObject({ status: 429, detail: "Not sent: the rate limit window is spent" })
    expect((error as ProcoreApiError).retryAfterMs).toBeGreaterThan(1_790_000)
  })

  test("stops waiting for a window when the connector stops", async () => {
    recordFetch(() => json([], 200, rateLimit(0, 30)))
    const shutdown = new AbortController()
    const stages = (await connect({}, undefined, shutdown.signal)).company(7).projectStages

    await stages.list()
    const waiting = stages.list({ signal: new AbortController().signal })
    await settle()
    shutdown.abort(new Error("stopped"))

    expect(String(await rejection(waiting))).toContain("stopped")
  })

  test("holds the next request until a spent window resets", async () => {
    const calls = recordFetch((_call, index) =>
      index === 0 ? json([], 200, rateLimit(0, 5)) : json([])
    )
    const procore = await connect()
    const stages = procore.company(7).projectStages

    await stages.list()
    jest.useFakeTimers()
    const next = stages.list()
    await settle()

    expect(calls).toHaveLength(1)

    await runTimers(next)

    expect(calls).toHaveLength(2)
  })
})

describe("Procore pages", () => {
  const link = (next?: number) =>
    [
      '<https://api.procore.com/rest/v1.3/companies/7/users?page=1&sort=name,email>; rel="first"',
      next &&
        `<https://api.procore.com/rest/v1.3/companies/7/users?page=${next}&sort=name,email>; rel="next"`,
      '<https://api.procore.com/rest/v1.3/companies/7/users?page=3&sort=name,email>; rel="last"',
    ]
      .filter(Boolean)
      .join(", ")

  test("describes the page from Procore's headers", async () => {
    recordFetch(() => json([{ id: 1 }], 200, { Total: "250", "Per-Page": "100", Link: link(2) }))
    const procore = await connect()

    expect(await procore.company(7).users.list()).toEqual({
      items: [{ id: 1 }],
      total: 250,
      perPage: 100,
      nextPage: 2,
    })
  })

  test("walks the pages until Procore names no next one", async () => {
    const calls = recordFetch((call) => {
      const page = Number(call.url.searchParams.get("page"))

      return json([{ id: page }], 200, { Link: link(page < 3 ? page + 1 : undefined) })
    })
    const procore = await connect()

    const users = await collect(procore.company(7).users.listAll({ sort: "name" }))

    expect(users).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
    expect(calls.map((call) => call.url.searchParams.get("page"))).toEqual(["1", "2", "3"])
    expect(calls.every((call) => call.url.searchParams.get("sort") === "name")).toBe(true)
  })

  test("stops a list whose next page does not move forward", async () => {
    recordFetch(() => json([{ id: 1 }], 200, { Link: link(1) }))
    const procore = await connect()

    const error = await rejection(collect(procore.company(7).users.listAll()))

    expect(String(error)).toContain("The list is incomplete")
  })

  test("starts a walk at the page asked for", async () => {
    const calls = recordFetch(() => json([{ id: 5 }]))
    const procore = await connect()

    await collect(procore.company(7).users.listAll({ page: 5 }))

    expect(calls.map((call) => call.url.searchParams.get("page"))).toEqual(["5"])
  })

  test("refuses a next link that names no page", async () => {
    recordFetch(() =>
      json([], 200, { Link: '<https://api.procore.com/rest/v1.3/companies/7/users>; rel="next"' })
    )
    const procore = await connect()

    expect(String(await rejection(procore.company(7).users.list()))).toContain(
      "next page link names no page"
    )
  })

  test("collects every id across pages", async () => {
    const calls = recordFetch((call) =>
      call.url.searchParams.get("page") === "1"
        ? json([11, 12], 200, {
            Link: '<https://api.procore.com/rest/v1.1/projects?page=2>; rel="next"',
          })
        : json([13])
    )
    const procore = await connect()

    expect(await procore.company(7).projects.listIds()).toEqual([11, 12, 13])
    expect(calls).toHaveLength(2)
  })
})

describe("Procore requests", () => {
  test("sends a user with an avatar as multipart form data", async () => {
    const calls = recordFetch(() => json({ id: 42 }, 201))
    const procore = await connect()
    const avatar = new File(["png"], "ada.png", { type: "image/png" })

    await procore.company(7).users.create({
      last_name: "Lovelace",
      email_address: "ada@example.com",
      is_employee: true,
      avatar,
    })

    const body = calls[0]?.body
    expect(body).toBeInstanceOf(FormData)
    expect([...(body as FormData).keys()]).toEqual([
      "user[last_name]",
      "user[email_address]",
      "user[is_employee]",
      "user[avatar]",
    ])
    expect((body as FormData).get("user[is_employee]")).toBe("true")
    expect(((body as FormData).get("user[avatar]") as File).name).toBe("ada.png")
  })

  test("asks for project stages in a language", async () => {
    const calls = recordFetch(() => json([]))
    const procore = await connect()

    await procore.company(7).projectStages.list({ language: "fr-CA" })

    expect(calls[0]?.headers.get("accept-language")).toBe("fr-CA")
  })

  test("sends requests to the environment's API host", async () => {
    const calls = recordFetch(() => json([]))
    const procore = await connect({ environment: "monthly-sandbox" })

    await procore.companies.list()

    expect(calls[0]?.url.origin).toBe("https://api-monthly.procore.com")
  })

  test("refuses an id that is not a positive integer, before any request", async () => {
    const calls = recordFetch(() => json({}))
    const procore = await connect()

    expect(() => procore.company(0)).toThrow("[SixbProcore] Invalid companyId")
    expect(String(await rejection(procore.company(7).projects.get(1.5)))).toContain("projectId")
    expect(
      String(
        await rejection(
          procore
            .company(7)
            .projects.filterValues(11, "../users", { tool: "commitments", tab: "x" })
        )
      )
    ).toContain("filterName")
    expect(calls).toHaveLength(0)
  })

  test("refuses a sync Procore would refuse whole, before any request", async () => {
    const calls = recordFetch(() => json({}))
    const users = (await connect()).company(7).users

    expect(String(await rejection(users.sync([])))).toContain("A sync takes 1 to 1000 records")
    expect(String(await rejection(users.sync(Array(1001).fill({ id: 1 }))))).toContain(
      "A sync takes 1 to 1000 records"
    )
    expect(calls).toHaveLength(0)
  })

  test("reads Procore's reasons by attribute", async () => {
    recordFetch(() => json({ errors: { name: ["can't be blank"], base: "Invalid" } }, 422))
    const procore = await connect()

    const error = (await rejection(
      procore.company(7).projects.create({ name: "" })
    )) as ProcoreApiError

    expect(error.message).toBe(
      "[SixbProcore] POST rest/v1.0/projects failed (HTTP 422): name can't be blank; base Invalid"
    )
    expect(error.errors).toEqual({ name: ["can't be blank"], base: ["Invalid"] })
  })

  test("reads a list of messages", async () => {
    recordFetch(() => json({ errors: ["Name is taken", "Code is invalid"] }, 400))
    const procore = await connect()

    const error = await rejection(procore.company(7).projectStages.create({ name: "Warranty" }))

    expect(error).toMatchObject({ detail: "Name is taken; Code is invalid" })
  })

  test("refuses an answer of the wrong shape", async () => {
    recordFetch(() => json({ id: 1 }))
    const procore = await connect()

    expect(String(await rejection(procore.company(7).users.list()))).toContain(
      "[SixbProcore] Invalid Procore response to GET rest/v1.3/companies/7/users: expected a JSON array."
    )
  })
})
