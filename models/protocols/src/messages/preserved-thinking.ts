import type { JsonObject, JsonValue } from "@sixb/core/models"
import { object } from "../json"

export const THINKING_BLOCK_TYPES = ["thinking", "redacted_thinking"]

/** Lets a request choose what happens to thinking written before its prefix changed. */
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01"

/** Every Claude after 5: Fable and Mythos start at 5.1, the others at 5.5. A date is no version. */
const PRESERVED_THINKING_MODEL = /^claude-[a-z]+-(?:5-[1-9]\d?|[6-9]|[1-9]\d)(?:-|$)/

interface MessagesPreservedThinking {
  readonly body: JsonObject
  /** Beta features the body needs, for {@link addMessagesBetas}. */
  readonly betas: readonly string[]
}

/**
 * Keep a conversation going once something before its replayed thinking has changed.
 *
 * These models sign each thinking block over the system prompt, the tools and the messages before
 * it. When one of them changes, the block is stale: Claude refuses the request, on every retry, or
 * reads reasoning about content that is gone. Sixb changes them on purpose: a deploy edits the
 * prompt or a tool, a long thread is compacted, a long turn clears old tool results.
 *
 * So the request asks Claude to drop the stale blocks alone and read the rest. That setting is part
 * of adaptive thinking, which these models run by default and is spelled out here to carry it. With
 * thinking off they refuse the setting but still check, so no thinking is replayed at all, nor the
 * notes Claude wrote between tool calls, which it signs the same way.
 *
 * `model` is Claude's own name, not an Azure deployment's. Other models get the body unchanged.
 */
export function messagesPreservedThinking(
  body: JsonObject,
  model: string
): MessagesPreservedThinking {
  if (!PRESERVED_THINKING_MODEL.test(model)) return { body, betas: [] }

  const thinking = object(body.thinking) ?? { type: "adaptive" }
  if (thinking.type !== "adaptive") {
    return { body: { ...body, messages: withoutThinking(body.messages ?? []) }, betas: [] }
  }
  return {
    body: {
      ...body,
      thinking: { ...thinking, block_binding: { prefix_mismatch_behavior: "drop_block" } },
    },
    betas: [THINKING_BINDING_BETA],
  }
}

/** Add `betas` to the `anthropic-beta` header, beside those the project already asks for. */
export function addMessagesBetas(headers: Headers, betas: readonly string[]): void {
  const asked = headers.get("anthropic-beta")?.split(",") ?? []
  const names = new Set([...asked, ...betas].map((name) => name.trim()).filter(Boolean))
  if (names.size > 0) headers.set("anthropic-beta", [...names].join(","))
}

/** No turn is left empty: `messagesInput` never ends one on thinking. */
function withoutThinking(messages: JsonValue): JsonValue {
  if (!Array.isArray(messages)) return messages
  return messages.map((value) => {
    const message = object(value)
    if (message?.role !== "assistant" || !Array.isArray(message.content)) return value
    return {
      ...message,
      content: message.content.filter(
        (block) => !THINKING_BLOCK_TYPES.includes(String(object(block)?.type))
      ),
    }
  })
}
