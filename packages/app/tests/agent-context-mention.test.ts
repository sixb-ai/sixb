import { describe, expect, test } from "bun:test"
import {
  findAgentContextMention,
  mentionSpansWords,
  removeAgentContextMention,
} from "../src/agent/utils/context-mention"

describe("agent context mentions", () => {
  test("finds only the token immediately before the caret", () => {
    expect(findAgentContextMention("Check @inv-12", 13)).toEqual({
      start: 6,
      end: 13,
      query: "inv-12",
    })
    expect(findAgentContextMention("email@example.com", 17)).toBeNull()
    expect(findAgentContextMention("Ask @", 5)).toEqual({ start: 4, end: 5, query: "" })
  })

  // Guard proof: end the query at the first space, as before; "@Dana Reyes" stops at "Dana".
  test("runs across the words of a name", () => {
    const mention = findAgentContextMention("Ask @Dana Reyes", 15)
    expect(mention).toEqual({ start: 4, end: 15, query: "Dana Reyes" })
    expect(mention && mentionSpansWords(mention)).toBe(true)
    expect(findAgentContextMention("Ask @Dana ", 10)).toEqual({ start: 4, end: 10, query: "Dana " })
  })

  test("ends where a sentence goes on: two spaces, a new line, a space first, or many words", () => {
    expect(findAgentContextMention("Ask @Dana  about", 16)).toBeNull()
    expect(findAgentContextMention("Ask @Dana\nabout", 15)).toBeNull()
    expect(findAgentContextMention("Ask @ Dana", 10)).toBeNull()
    expect(findAgentContextMention("@dana can you check the filters", 31)).toBeNull()
  })

  test("removes UI syntax without adding it to the sent text", () => {
    expect(
      removeAgentContextMention("Check @inv-12", { start: 6, end: 13, query: "inv-12" })
    ).toEqual({ value: "Check ", caret: 6 })
    expect(
      removeAgentContextMention("Ask @Dana Reyes", { start: 4, end: 15, query: "Dana Reyes" })
    ).toEqual({ value: "Ask ", caret: 4 })
  })
})
