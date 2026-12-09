import { describe, expect, test } from "bun:test"
import {
  type AgentContextEntryInput,
  MAX_AGENT_CONTEXT_LABEL_LENGTH,
} from "@sixb/core/agents/context"
import {
  entriesAfterEdit,
  entriesBesideText,
  inlineMentions,
  inlineSegments,
  mentionAtCaret,
  mentionLabel,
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

describe("the label an object is written under", () => {
  const free = () => false

  test("is its name, with its id when the message writes another under that name", () => {
    expect(mentionLabel("Dana Reyes", "t-1", free)).toBe("Dana Reyes")
    expect(mentionLabel("Dana Reyes", "t-2", (label) => label === "Dana Reyes")).toBe(
      "Dana Reyes (t-2)"
    )
  })

  // Guard proof: return `title` uncut from mentionLabel; the label runs past the limit, and the
  // API refuses the message that carries it.
  test("never runs past what a context label holds, and keeps the id it needs", () => {
    const long = `Replace ${"the filter and ".repeat(20)}the pump`

    const alone = mentionLabel(long, "wo-9", free)
    expect(alone.length).toBeLessThanOrEqual(MAX_AGENT_CONTEXT_LABEL_LENGTH)
    expect(alone.endsWith("…")).toBe(true)

    const withId = mentionLabel(long, "wo-9", (label) => label === alone)
    expect(withId.length).toBeLessThanOrEqual(MAX_AGENT_CONTEXT_LABEL_LENGTH)
    expect(withId.endsWith("… (wo-9)")).toBe(true)

    // An id that fills the label by itself names the object alone.
    const endless = "x".repeat(MAX_AGENT_CONTEXT_LABEL_LENGTH)
    expect(mentionLabel(long, endless, () => true)).toHaveLength(MAX_AGENT_CONTEXT_LABEL_LENGTH)
  })
})
