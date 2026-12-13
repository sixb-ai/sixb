import { describe, expect, test } from "bun:test"
import { resolvePgPoolMax } from "../src/index"

describe("resolvePgPoolMax", () => {
  test("prefers explicit options.max over SIXB_PG_POOL_MAX and default", () => {
    expect(resolvePgPoolMax(4, "20")).toBe(4)
    expect(resolvePgPoolMax(12, "invalid")).toBe(12)
  })

  test("falls back to SIXB_PG_POOL_MAX when options.max is omitted, then 10", () => {
    expect(resolvePgPoolMax(undefined, undefined)).toBe(10)
    expect(resolvePgPoolMax(undefined, "  ")).toBe(10)
    expect(resolvePgPoolMax(undefined, "6")).toBe(6)
    expect(resolvePgPoolMax(undefined, " 15 ")).toBe(15)
  })

  test("rejects non-positive or non-integer SIXB_PG_POOL_MAX", () => {
    expect(() => resolvePgPoolMax(undefined, "0")).toThrow("SIXB_PG_POOL_MAX")
    expect(() => resolvePgPoolMax(undefined, "-2")).toThrow("SIXB_PG_POOL_MAX")
    expect(() => resolvePgPoolMax(undefined, "4.5")).toThrow("SIXB_PG_POOL_MAX")
    expect(() => resolvePgPoolMax(undefined, "abc")).toThrow("SIXB_PG_POOL_MAX")
  })
})
