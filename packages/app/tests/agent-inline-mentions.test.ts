import { describe, expect, test } from "bun:test"
import type { AgentContextEntryInput } from "@sixb/core/agents/context"
import {
  entriesAfterEdit,
  entriesBesideText,
  inlineMentions,
  inlineSegments,
  mentionAtCaret,
} from "../src/agent/utils/inline-mentions"

function picked(primaryId: string, label: string): AgentContextEntryInput {
  return {
    context: { kind: "object", ref: { objectTypeId: "Technician", primaryId }, label },
    origin: "explicit",
  }
}

const dana = picked("t-1", "Dana Reyes")
const order = picked("wo-1", "WO-1042")
const page: AgentContextEntryInput = {
  context: { kind: "object", ref: { objectTypeId: "Facility", primaryId: "f-1" }, label: "Plant" },
  origin: "ambient",
}

describe("objects written in the text", () => {
  test("are the explicit objects whose @label starts and ends a word", () => {
    const text = "Ask @Dana Reyes's crew about @WO-1042, not @Plant"
    const mentions = inlineMentions(text, [dana, order, page])

    expect(mentions.map((mention) => text.slice(mention.start, mention.end))).toEqual([
      "@Dana Reyes",
      "@WO-1042",
    ])
    expect(inlineMentions("Ask @Dana Reyesy", [dana])).toEqual([])
    expect(inlineMentions("mail@Dana Reyes", [dana])).toEqual([])
    // The page's context is no mention, though the text names it: it stays a chip.
    expect(entriesBesideText([dana, order, page], mentions)).toEqual([page])
  })

  test("cut the text into what to draw", () => {
    const text = "Ask @Dana Reyes now"
    expect(inlineSegments(text, inlineMentions(text, [dana])).map((part) => part.text)).toEqual([
      "Ask ",
      "@Dana Reyes",
      " now",
    ])
  })

  test("leave with an edit that breaks or removes them, and only them", () => {
    const before = "Ask @Dana Reyes about @WO-1042"

    expect(entriesAfterEdit([dana, order, page], before, "Ask @Dana Rey about @WO-1042")).toEqual([
      order,
      page,
    ])
    expect(entriesAfterEdit([dana, order, page], before, `${before} today`)).toEqual([
      dana,
      order,
      page,
    ])
  })

  test("go whole: Backspace takes the one it ends or is inside, Delete the one it starts", () => {
    const mentions = inlineMentions("Ask @Dana Reyes now", [dana])

    expect(mentionAtCaret(mentions, 15, "Backspace")?.start).toBe(4)
    expect(mentionAtCaret(mentions, 4, "Backspace")).toBeNull()
    expect(mentionAtCaret(mentions, 4, "Delete")?.start).toBe(4)
    expect(mentionAtCaret(mentions, 15, "Delete")).toBeNull()
  })
})
