import { describe, expect, test } from "bun:test"
import {
  AI_MODEL_CALL_OUTPUT_TOKEN_ALLOWANCE,
  aiModelCallOutputTokenAllowance,
  estimateAiModelCallInputTokens,
  estimatedAiModelCallTotalTokens,
  reservedOutputTokens,
} from "../src/models/execution/model-call-admission"

describe("AI model-call admission estimates", () => {
  test("estimates a text request from its UTF-8 bytes and adds the internal output allowance", () => {
    // The prepared request serializes to 68 characters but 72 UTF-8 bytes.
    const estimate = estimateAiModelCallInputTokens({
      prompt: [{ role: "user", content: [{ type: "text", text: "日本" }] }],
      tools: undefined,
      responseFormat: undefined,
    })
    const allowance = aiModelCallOutputTokenAllowance(undefined)

    expect(estimate).toEqual({ status: "estimated", tokens: 18, method: "utf8BytesDividedByFour" })
    expect(allowance).toBe(AI_MODEL_CALL_OUTPUT_TOKEN_ALLOWANCE)
    expect(estimatedAiModelCallTotalTokens(estimate, allowance)).toBe(18 + 4_096)
  })

  test("reports non-text model inputs as unavailable instead of free", () => {
    const estimate = estimateAiModelCallInputTokens({
      prompt: [
        {
          role: "user",
          content: [
            { type: "file", mediaType: "image/png", data: new URL("data:image/png;base64,AA") },
          ],
        },
      ],
      tools: undefined,
      responseFormat: undefined,
    })

    expect(estimate).toEqual({ status: "unavailable", reason: "nonTextInput" })
    expect(estimatedAiModelCallTotalTokens(estimate, 4_096)).toBeUndefined()
  })

  // Reasoning models keep their state for the next call of a turn, and a tool returns any JSON: seen
  // as files, either would stop an agent under any limit. Removal proof: look for a `type` of "file"
  // or "provider-state" anywhere in the prompt in hasFileInput.
  test("counts provider state and tool JSON as text, whatever their types are named", () => {
    const estimate = estimateAiModelCallInputTokens({
      prompt: [
        {
          role: "assistant",
          content: [
            {
              type: "provider-state",
              providerId: "openai",
              data: { item: { type: "reasoning", encrypted_content: "a".repeat(4_000) } },
            },
            { type: "tool-call", toolCallId: "call", toolName: "list", input: {} },
          ],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call",
              toolName: "list",
              output: { type: "json", value: [{ type: "file", name: "invoice.pdf" }] },
            },
          ],
        },
      ],
      tools: [],
      responseFormat: undefined,
    })

    if (estimate.status !== "estimated") throw new Error("Expected an estimate")
    expect(estimate.tokens).toBeGreaterThan(1_000)
  })

  // Removal proof: serialize the request without withoutOriginalOutput.
  test("leaves out a tool's full result, which the model reads only a part of", () => {
    const estimate = estimateAiModelCallInputTokens({
      prompt: [
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "call",
              toolName: "export",
              output: { type: "text", value: "40,000 rows, saved to a file." },
              originalOutput: "a".repeat(400_000),
            },
          ],
        },
      ],
      tools: [],
      responseFormat: undefined,
    })

    if (estimate.status !== "estimated") throw new Error("Expected an estimate")
    expect(estimate.tokens).toBeLessThan(100)
  })

  test("reserves an ordinary answer, however long the model may write", () => {
    expect(reservedOutputTokens(128_000)).toBe(4_096)
    expect(reservedOutputTokens(undefined)).toBe(4_096)
    expect(reservedOutputTokens(500)).toBe(500)
  })
})
