import { describe, expect, test } from "bun:test"
import type { JsonObject } from "@sixb/core/models"
import { messagesPreservedThinking } from "../src/messages"

const thinking = { type: "thinking", thinking: "", signature: "signed" }
const redacted = { type: "redacted_thinking", data: "opaque" }
const call = { type: "tool_use", id: "call", name: "read", input: {} }
const question = { role: "user", content: [{ type: "text", text: "Go" }] }
const result = {
  role: "user",
  content: [{ type: "tool_result", tool_use_id: "call", content: "ok" }],
}

function body(overrides: JsonObject = {}): JsonObject {
  return {
    messages: [question, { role: "assistant", content: [thinking, redacted, call] }, result],
    ...overrides,
  }
}

const BINDING = { block_binding: { prefix_mismatch_behavior: "drop_block" } }
const BETAS = ["thinking-binding-controls-2026-08-01"]

describe("messagesPreservedThinking", () => {
  test.each([
    "claude-fable-5-1",
    "claude-fable-5-2-fast",
    "claude-mythos-5-2",
    "claude-opus-5-5",
    "claude-opus-5-6",
    "claude-sonnet-5-5-20261101",
    "claude-sonnet-5-6",
    "claude-haiku-5-5",
    "claude-sonnet-6",
  ])("asks %s to drop only the thinking that no longer matches", (model) => {
    // Thinking runs by default, so a request without the field gets it spelled out.
    expect(messagesPreservedThinking(body(), model)).toEqual({
      body: body({ thinking: { type: "adaptive", ...BINDING } }),
      betas: BETAS,
    })
    expect(
      messagesPreservedThinking(
        body({ thinking: { type: "adaptive", display: "summarized" } }),
        model
      ).body.thinking
    ).toEqual({ type: "adaptive", display: "summarized", ...BINDING })
  })

  // Removal proof: drop the `thinking.type` check. Claude refuses the setting with thinking off:
  // "thinking.disabled.block_binding: Extra inputs are not permitted".
  test.each(["disabled", "between_tools"])("replays no thinking with thinking %s", (type) => {
    const off = body({ thinking: { type } })
    expect(messagesPreservedThinking(off, "claude-haiku-5-5")).toEqual({
      body: {
        ...off,
        messages: [question, { role: "assistant", content: [call] }, result],
      },
      betas: [],
    })
  })

  // These neither check the thinking they replay nor are known to take the setting.
  test.each([
    "claude-fable-5",
    "claude-opus-5",
    "claude-sonnet-5-20260401",
    "claude-opus-4-8",
    "claude-sonnet-4-20250514",
    "claude-3-7-sonnet-20250219",
    "my-deployment",
    "",
  ])("leaves %s's request alone", (model) => {
    for (const request of [body(), body({ thinking: { type: "disabled" } })]) {
      const prepared = messagesPreservedThinking(request, model)
      expect(prepared.body).toBe(request)
      expect(prepared.betas).toEqual([])
    }
  })
})
