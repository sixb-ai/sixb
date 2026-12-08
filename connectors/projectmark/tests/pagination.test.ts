import { afterEach, describe, expect, test } from "bun:test"
import { collect, connect, json, recordFetch, rejection, rows } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

function pages(calls: { url: URL }[]): (string | null)[] {
  return calls.map((call) => call.url.searchParams.get("page"))
}

describe("listAll", () => {
  test("asks for 500 records a page and stops on the first page that is not full", async () => {
    const answers = [rows(0, 500), rows(500, 500), rows(1000, 3)]
    const calls = recordFetch((_call, index) => json(answers[index]))

    const client = await connect()
    const records = await collect(client.opportunities.listAll({ updatedAt: "2026-12-01" }))

    expect(records).toHaveLength(1003)
    expect(records.at(-1)?.id).toBe("record-1002")
    expect(pages(calls)).toEqual(["1", "2", "3"])

    for (const call of calls) {
      expect(call.url.searchParams.get("amount")).toBe("500")
      expect(call.url.searchParams.get("updatedAt")).toBe("2026-12-01")
    }
  })

  test("asks for one more page when the last one is exactly full", async () => {
    const answers = [rows(0, 2), rows(2, 2), []]
    const calls = recordFetch((_call, index) => json(answers[index]))

    const client = await connect()
    const records = await collect(client.contacts.listAll({ amount: 2 }))

    expect(records).toHaveLength(4)
    expect(pages(calls)).toEqual(["1", "2", "3"])
  })

  test("starts from the page it is given and keeps a route's own filters", async () => {
    const calls = recordFetch(() => json(rows(0, 1)))

    const client = await connect()
    await collect(client.professionals.listAll({ page: 4, amount: 2, includeInactive: true }))

    expect(calls).toHaveLength(1)
    expect(Object.fromEntries(calls[0]?.url.searchParams ?? [])).toEqual({
      page: "4",
      amount: "2",
      includeInactive: "true",
    })
  })

  test("takes a page longer than asked as the whole list", async () => {
    const calls = recordFetch(() => json(rows(0, 5)))

    const client = await connect()
    const records = await collect(client.companies.listAll({ amount: 2 }))

    expect(records).toHaveLength(5)
    expect(calls).toHaveLength(1)
  })

  test("fails when a page repeats the one before, instead of walking forever", async () => {
    // Bounded, so that losing the guard fails this test by name instead of stalling the run.
    const calls = recordFetch((_call, index) => {
      if (index > 1) throw new Error("The walk went past the repeated page.")

      return json(rows(0, 2))
    })
    const client = await connect()

    const error = await rejection(collect(client.companyProjects.listAll({ amount: 2 })))

    expect(String(error)).toContain(
      "Pagination did not advance: page 2 starts with the same record as page 1."
    )
    expect(calls).toHaveLength(2)
  })
})
