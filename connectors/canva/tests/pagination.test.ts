import { afterEach, describe, expect, test } from "bun:test"
import { collect, connect, json, recordFetch, rejection } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

describe("Canva pagination", () => {
  test("follows continuation tokens to the last page and keeps the filters", async () => {
    const pages: Record<string, unknown> = {
      first: { items: [{ id: "DAF1" }, { id: "DAF2" }], continuation: "second" },
      second: { items: [{ id: "DAF3" }], continuation: null },
    }
    const calls = recordFetch((call) =>
      json(pages[call.url.searchParams.get("continuation") ?? "first"])
    )
    const canva = await connect()

    const designs = await collect(canva.designs.listAll({ ownership: "owned", limit: 2 }))

    expect(designs.map((design) => design.id)).toEqual(["DAF1", "DAF2", "DAF3"])
    expect(calls.map((call) => call.url.search)).toEqual([
      "?ownership=owned&limit=2",
      "?ownership=owned&limit=2&continuation=second",
    ])
  })

  test("fails instead of looping when Canva returns the same token again", async () => {
    const calls = recordFetch(() => json({ items: [{ id: "DAF1" }], continuation: "again" }))
    const canva = await connect()

    const error = await rejection(collect(canva.designs.listAll()))

    expect((error as Error).message).toContain("same continuation token twice")
    expect(calls).toHaveLength(2)
  })
})
