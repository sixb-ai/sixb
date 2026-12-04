import { describe, expect, test } from "bun:test"
import { normalizeDuckDbTimestampValue } from "../src/internal/duckdb-timestamp"

describe("normalizeDuckDbTimestampValue", () => {
  test("normalizes timestamp strings with negative offsets to UTC", () => {
    // QuickBooks sends timestamps with Pacific offset (-08:00)
    expect(normalizeDuckDbTimestampValue("2017-01-02T09:51:02-08:00")).toBe(
      "2017-01-02T17:51:02.000Z"
    )
    expect(normalizeDuckDbTimestampValue("2024-06-15T12:00:00-05:00")).toBe(
      "2024-06-15T17:00:00.000Z"
    )
  })

  test("normalizes timestamp strings with positive offsets to UTC", () => {
    expect(normalizeDuckDbTimestampValue("2017-01-02T09:51:02+05:30")).toBe(
      "2017-01-02T04:21:02.000Z"
    )
    expect(normalizeDuckDbTimestampValue("2024-01-01T15:30:00+01:00")).toBe(
      "2024-01-01T14:30:00.000Z"
    )
  })

  test("preserves UTC timestamp strings with Z without modifying them", () => {
    expect(normalizeDuckDbTimestampValue("2017-01-02T17:51:02Z")).toBe("2017-01-02T17:51:02Z")
    expect(normalizeDuckDbTimestampValue("2017-01-02T17:51:02.123Z")).toBe(
      "2017-01-02T17:51:02.123Z"
    )
  })

  test("refuses a calendar day that does not exist", () => {
    for (const value of ["2026-02-29T10:00:00-08:00", "2026-02-30T10:00:00Z"]) {
      expect(() => normalizeDuckDbTimestampValue(value)).toThrow("names a day that does not exist")
    }
  })

  // DuckDB 2.0's appender drops a zone name instead of refusing it: 10:00 EST would read as 10:00
  // UTC.
  test("refuses a zone DuckDB would drop", () => {
    for (const zone of ["GMT", "EST", "America/New_York", "GMT+0200", "UTC+2", "+02"]) {
      expect(() => normalizeDuckDbTimestampValue(`2026-09-09 10:00:00 ${zone}`)).toThrow(
        "is not a timestamp DuckDB reads"
      )
    }
  })

  test("normalizes Date instances to ISO UTC strings", () => {
    const date = new Date("2017-01-02T17:51:02.000Z")
    expect(normalizeDuckDbTimestampValue(date)).toBe("2017-01-02T17:51:02.000Z")
  })

  test("keeps a timestamp that names no offset", () => {
    for (const value of ["2026-09-09", "2026-09-09 10:00:00", " 2026-09-09 10:00:00 UTC "]) {
      expect(normalizeDuckDbTimestampValue(value)).toBe(value)
    }
  })

  test("refuses a string that is not a timestamp", () => {
    for (const value of ["not-a-timestamp", "9/9/2026"]) {
      expect(() => normalizeDuckDbTimestampValue(value)).toThrow("is not a timestamp DuckDB reads")
    }
  })
})
