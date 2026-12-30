import { describe, expect, test } from "bun:test"
import { jsonbText } from "../src/jsonb"

describe("a value as jsonb accepts it", () => {
  // Removal proof: match only the refused escapes, without stepping over the others; a backslash
  // the text holds is cut in two, and what is left is not JSON.
  test("replaces only the characters it cannot hold", () => {
    const stored = (value: unknown) => JSON.parse(jsonbText(value))

    expect(stored({ "k\u0000": ["a\u0000b", "\ud83d", "\ude00!", "\udbff\u0000"] })).toEqual({
      "k\ufffd": ["a\ufffdb", "\ufffd", "\ufffd!", "\ufffd\ufffd"],
    })
    for (const text of ["😀", "\\u0000", "\\\\u0000", "\\ud83d", '"\\"', "\u0001\t\n", "é�"]) {
      expect(stored(text)).toBe(text)
    }
  })
})
