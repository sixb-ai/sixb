import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { AgentToolPublicError } from "../src/agents/errors"
import { MODEL_CALL_RETRY } from "../src/agents/model-call-retry"
import { runModelLoop } from "../src/agents/model-loop"
import type {
  LanguageModelRequest,
  LanguageModelStreamEvent,
  ModelAssistantPart,
  ModelCallEndEvent,
  ModelMessage,
  ModelTool,
  ModelUiChunk,
  ProviderData,
} from "../src/models"
import {
  ModelProviderError,
  ModelStreamError,
  rateModelCall,
  StructuredOutputError,
} from "../src/models"
import { ModelUsageRecordingError } from "../src/models/execution/errors"
import { MODEL_CALL_IDLE_MS, reportModelCalls } from "../src/models/language-call"
import { MockLanguageModel, streamFromArray } from "./helpers/models"

const USAGE = {
  inputTokens: 10,
  outputTokens: 4,
  uncachedInputTokens: 8,
  cacheReadInputTokens: 2,
  raw: { prompt_tokens: 10, completion_tokens: 4 },
} as const

const MOCK_DEFINITION = {
  kind: "language",
  providerId: "mock",
  modelId: "mock-model",
  capabilities: {
    inputMediaTypes: ["image/*"],
    reasoning: {
      canDisable: true,
      efforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
      budgetTokens: {},
    },
    localTools: true,
    parallelToolCalls: true,
    nativeStructuredOutput: true,
  },
} as const

function finish(finishReason: "stop" | "tool-calls" | "pause" = "stop"): LanguageModelStreamEvent {
  return { type: "finish", finishReason, usage: USAGE }
}

function modelFromCalls(calls: readonly (readonly LanguageModelStreamEvent[])[]) {
  let index = 0
  return new MockLanguageModel({
    stream: async () => streamFromArray(calls[index++] ?? calls.at(-1) ?? []),
  })
}

const echo: ModelTool<{ value: string }> = {
  name: "echo",
  description: "Echo a value.",
  inputSchema: {
    type: "object",
    properties: { value: { type: "string" } },
    required: ["value"],
    additionalProperties: false,
  },
  parseInput(value) {
    if (
      typeof value !== "object" ||
      value === null ||
      typeof (value as { value?: unknown }).value !== "string"
    ) {
      throw new TypeError("value must be a string")
    }
    return { value: (value as { value: string }).value }
  },
  async execute(input) {
    return { echoed: input.value }
  },
  errorText(error) {
    return error instanceof Error ? error.message : "Tool failed."
  },
}

describe("runModelLoop, with replayed reasoning", () => {
  // Reproduce: return parsed.content from the response's complete() in model-loop.ts, without
  // withBilledReasoning; the reasoning the next call reads again then weighs its JSON, up to 15
  // bytes a token, and the thread compacts at two to four times what its calls cost.
  test("gives each reasoning item what its step was billed, in the step and the next request", async () => {
    const reasoning = {
      type: "provider-state" as const,
      providerId: "test",
      data: { item: { type: "reasoning", summary: [], encrypted_content: "g".repeat(4_400) } },
    }
    const model = modelFromCalls([
      [
        { type: "stream-start" },
        reasoning,
        { type: "tool-call", toolCallId: "call", toolName: "echo", input: '{"value":"ok"}' },
        {
          type: "finish",
          finishReason: "tool-calls",
          usage: { inputTokens: 86, outputTokens: 200, reasoningOutputTokens: 185 },
        },
      ],
      [{ type: "stream-start" }, finish()],
    ])
    const sent: ModelMessage[][] = []

    const result = await runModelLoop({
      model,
      messages: [{ role: "user", content: [{ type: "text", text: "Count them." }] }],
      tools: [echo],
      maxSteps: 2,
      signal: new AbortController().signal,
      prepareStep: ({ messages }) => {
        sent.push([...messages])
        return undefined
      },
    })

    const billed = { ...reasoning, tokens: 185 }
    expect(result.steps[0]?.content).toContainEqual(billed)
    expect(
      sent[1]?.flatMap((message) => (message.role === "assistant" ? message.content : []))
    ).toContainEqual(billed)
  })
})

describe("runModelLoop", () => {
  // Removal proof: remove the unsuccessful-finish guard before executeToolCall.
  // Complete, valid JSON must not make an interrupted response executable.
  test.each(["content-filter", "error", "other", "unknown"] as const)(
    "does not execute tools after %s, but retains call accounting",
    async (finishReason) => {
      let executed = 0
      const accounting: ModelCallEndEvent[] = []
      const model = modelFromCalls([
        [
          { type: "stream-start" },
          { type: "tool-call", toolCallId: "call", toolName: "echo", input: '{"value":"ok"}' },
          { type: "finish", finishReason, usage: USAGE },
        ],
      ])
      await expect(
        runModelLoop({
          model: reportModelCalls(model, (event) => {
            accounting.push(event)
          }),
          messages: [],
          maxSteps: 1,
          signal: new AbortController().signal,
          tools: [
            {
              ...echo,
              execute: async () => {
                executed++
                return "executed"
              },
            },
          ],
        })
      ).rejects.toThrow("Cannot execute local tools")
      expect(executed).toBe(0)
      expect(accounting).toHaveLength(1)
      expect(accounting[0]?.usage).toEqual(USAGE)
    }
  )

  // Removal proof: drop the `withoutLocalToolCalls` branch; the loop throws instead of completing.
  test("ends on 'length' with what was produced, dropping its tool calls unexecuted", async () => {
    let executed = 0
    const model = modelFromCalls([
      [
        { type: "stream-start" },
        { type: "reasoning-start", id: "reasoning" },
        { type: "reasoning-delta", id: "reasoning", delta: "Thinking" },
        { type: "reasoning-end", id: "reasoning" },
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", delta: "Partial" },
        { type: "text-end", id: "text" },
        { type: "tool-call", toolCallId: "call", toolName: "echo", input: '{"value":"ok"}' },
        {
          type: "tool-call",
          toolCallId: "search",
          toolName: "web",
          input: "{}",
          providerExecuted: true,
        },
        { type: "finish", finishReason: "length", usage: USAGE },
      ],
    ])
    const result = await runModelLoop({
      model,
      messages: [],
      maxSteps: 3,
      signal: new AbortController().signal,
      tools: [
        {
          ...echo,
          execute: async () => {
            executed++
            return "executed"
          },
        },
      ],
    })
    expect(executed).toBe(0)
    expect(result).toMatchObject({ status: "completed", output: "Partial", finishReason: "length" })
    expect(result.steps).toHaveLength(1)
    expect(result.steps[0]?.content.map((part) => part.type)).toEqual([
      "reasoning",
      "text",
      "tool-call",
    ])
    expect(result.steps[0]?.content[2]).toMatchObject({
      toolCallId: "search",
      providerExecuted: true,
    })
  })

  test("keeps spans the output limit left open, except an unfinished tool call", async () => {
    // Removal proof: drop `settleTruncatedParts` from StreamAccumulator.complete; the loop fails
    // with "Stream finished with incomplete … content".
    let executed = 0
    const unfinished: LanguageModelStreamEvent[] = [
      { type: "stream-start" },
      { type: "reasoning-start", id: "reasoning" },
      { type: "reasoning-delta", id: "reasoning", delta: "Thinking" },
      { type: "text-start", id: "text" },
      { type: "text-delta", id: "text", delta: "Partial" },
      { type: "tool-input-start", id: "call", toolName: "echo" },
      { type: "tool-input-delta", id: "call", delta: '{"value":' },
    ]
    const result = await runModelLoop({
      model: modelFromCalls([
        [...unfinished, { type: "finish", finishReason: "length", usage: USAGE }],
      ]),
      messages: [],
      maxSteps: 2,
      signal: new AbortController().signal,
      tools: [{ ...echo, execute: async () => `${++executed}` }],
    })
    expect(executed).toBe(0)
    expect(result).toMatchObject({ status: "completed", output: "Partial", finishReason: "length" })
    expect(result.steps[0]?.content).toEqual([
      { type: "reasoning", text: "Thinking" },
      { type: "text", text: "Partial" },
    ])
    // Any other finish still has to close what it opened.
    await expect(
      runModelLoop({
        model: modelFromCalls([[...unfinished.slice(0, 5), finish()]]),
        messages: [],
        maxSteps: 1,
        signal: new AbortController().signal,
      })
    ).rejects.toThrow("Stream finished with incomplete")
  })

  test("keeps structured output failing on 'length', tool calls or not", async () => {
    // Removal proof: drop the `withoutLocalToolCalls` branch and a plain ModelStreamError escapes;
    // drop the structured branch's finish check and the truncated JSON validates.
    const model = modelFromCalls([
      [
        { type: "stream-start" },
        { type: "text-start", id: "text" },
        { type: "text-delta", id: "text", delta: '{"value":"ok"}' },
        { type: "text-end", id: "text" },
        { type: "tool-call", toolCallId: "call", toolName: "echo", input: '{"value":"ok"}' },
        { type: "finish", finishReason: "length", usage: USAGE },
      ],
    ])
    await expect(
      runModelLoop({
        model,
        messages: [],
        maxSteps: 2,
        signal: new AbortController().signal,
        tools: [echo],
        output: {
          name: "value",
          schema: { type: "object" },
          validate: (value) => value,
        },
      })
    ).rejects.toBeInstanceOf(StructuredOutputError)
  })

  test("normalizes metadata before completed steps, partial traces, and continuation requests", async () => {
    // Regression proof: return data unchanged in captureProviderData; undefined metadata then
    // either fails ingestion or survives the strict equality checks below.
    const metadata = {
      test: { signature: "signed", absent: undefined, nested: [{ absent: undefined }] },
    }
    const providerData = metadata as unknown as ProviderData
    const normalized = { test: { signature: "signed", nested: [{}] } }
    const events: LanguageModelStreamEvent[] = [
      { type: "stream-start" },
      { type: "reasoning-start", id: "reasoning", providerData },
      { type: "reasoning-delta", id: "reasoning", delta: "thinking" },
      {
        type: "reasoning-end",
        id: "reasoning",
        providerData: { end: { absent: undefined } } as unknown as ProviderData,
      },
      { type: "text-start", id: "text", providerData },
      { type: "text-delta", id: "text", delta: "answer" },
      { type: "text-end", id: "text" },
      {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "search",
        input: "{}",
        providerExecuted: true,
        providerData,
      },
      {
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "search",
        output: "found",
        providerExecuted: true,
        providerData,
      },
    ]
    const expected: ModelAssistantPart[] = [
      { type: "reasoning", text: "thinking", providerData: { ...normalized, end: {} } },
      { type: "text", text: "answer", providerData: normalized },
      {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "search",
        input: {},
        providerExecuted: true,
        providerData: normalized,
      },
      {
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "search",
        output: { type: "text", value: "found" },
        providerExecuted: true,
        providerData: normalized,
      },
    ]
    for (const interrupted of [false, true]) {
      const requests: ModelMessage[][] = []
      const abort = new AbortController()
      const model = new MockLanguageModel({
        stream: async (request) => {
          requests.push([...request.messages])
          return {
            events: (async function* () {
              if (requests.length > 1) {
                yield { type: "stream-start" } as const
                yield finish()
                return
              }
              yield* events
              if (interrupted) {
                abort.abort()
                throw new DOMException("Cancelled", "AbortError")
              }
              yield finish("pause")
            })(),
          }
        },
      })
      const result = await runModelLoop({ model, messages: [], maxSteps: 2, signal: abort.signal })
      if (interrupted) {
        expect(result.status).toBe("aborted")
        if (result.status !== "aborted") throw new Error("Expected interruption")
        expect(result.partialContent).toStrictEqual(expected)
      } else {
        expect(result.status).toBe("completed")
        expect(result.steps[0]?.content).toStrictEqual(expected)
        expect(requests[1]).toStrictEqual([{ role: "assistant", content: expected }])
      }
    }
    expect(Object.hasOwn(metadata.test, "absent")).toBe(true)
    expect(Object.hasOwn(metadata.test.nested[0]!, "absent")).toBe(true)
  })

  test("rejects malformed provider payloads after accounting and excludes them from partial traces", async () => {
    // Regression proof: remove assertJsonValue from captureJsonValue/normalizeProviderData;
    // malformed results or replay state then reach completed and partial model content.
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    const invalid = [new Date("2026-09-08T00:00:00Z"), 1n, NaN, [undefined], cycle]
    const malformed: LanguageModelStreamEvent[] = [
      ...invalid.flatMap((value) => [
        { type: "provider-state", providerId: "test", data: value },
        { type: "tool-result", toolCallId: "call-1", toolName: "search", output: value },
        { type: "text-start", id: "text", providerData: { test: value } },
      ]),
      { type: "provider-state", providerId: "", data: {} },
      ...[null, [], "invalid", { [Symbol("invalid")]: true }].map((providerData) => ({
        type: "text-start",
        id: "text",
        providerData,
      })),
      { type: "provider-state", providerId: "test", data: { absent: undefined } },
      {
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "search",
        output: { absent: undefined },
      },
    ] as unknown as LanguageModelStreamEvent[]
    for (const event of malformed) {
      for (const interrupted of [false, true]) {
        const calls: ModelCallEndEvent[] = []
        const abort = new AbortController()
        const model = new MockLanguageModel({
          stream: async () => ({
            events: (async function* () {
              yield { type: "stream-start" } as const
              yield event
              if (event.type === "text-start") yield { type: "text-end", id: "text" } as const
              if (interrupted) {
                abort.abort()
                throw new DOMException("Cancelled", "AbortError")
              }
              yield finish()
            })(),
          }),
        })
        const result = runModelLoop({
          model: reportModelCalls(model, (call) => {
            calls.push(call)
          }),
          messages: [],
          maxSteps: 1,
          signal: abort.signal,
        })
        if (interrupted) {
          const partial = await result
          expect(partial.status).toBe("aborted")
          if (partial.status !== "aborted") throw new Error("Expected interruption")
          expect(partial.partialContent).toEqual([])
        } else {
          await expect(result).rejects.toThrow()
          expect(calls[0]?.usage).toEqual(USAGE)
        }
        expect(calls).toHaveLength(1)
      }
    }
  })

  // Regression proof: remove the tool-output or model-output JSON assertion in executeToolCall, or
  // publish success before toModelOutput; the failure then appears as a result or as two outcomes.
  test.each([
    { stage: "execute", failure: "throws" },
    { stage: "projection", failure: "throws" },
    { stage: "execute", failure: "returns non-JSON" },
    { stage: "projection", failure: "returns non-JSON" },
  ] as const)(
    "keeps a tool $stage that $failure recoverable with exactly one outcome",
    async ({ stage, failure }) => {
      const thrown = new Error(`${stage} failed`)
      const invalid = { absent: undefined } as never
      const chunks: ModelUiChunk[] = []
      const result = await runModelLoop({
        model: modelFromCalls([
          [
            { type: "stream-start" },
            { type: "tool-call", toolCallId: "echo-1", toolName: "echo", input: '{"value":"ok"}' },
            finish("tool-calls"),
          ],
          [{ type: "stream-start" }, finish()],
        ]),
        messages: [],
        tools: [
          {
            ...echo,
            async execute(input: { value: string }, context) {
              if (stage !== "execute") return echo.execute(input, context)
              if (failure === "throws") throw thrown
              return invalid
            },
            toModelOutput() {
              if (stage !== "projection") return { type: "text", value: "valid" }
              if (failure === "throws") throw thrown
              return { type: "json", value: invalid }
            },
            errorText: (error) => (error === thrown ? thrown.message : "Invalid tool output"),
          },
        ],
        maxSteps: 2,
        signal: new AbortController().signal,
        onEvent(chunk) {
          chunks.push(chunk)
        },
      })
      const errorText = failure === "throws" ? thrown.message : "Invalid tool output"
      expect(result.status).toBe("completed")
      expect(result.steps[0]?.content[1]).toStrictEqual({
        type: "tool-result",
        toolCallId: "echo-1",
        toolName: "echo",
        output: { type: "error-text", value: errorText },
      })
      expect(chunks.filter((chunk) => chunk.type.startsWith("tool-output-"))).toEqual([
        { type: "tool-output-error", toolCallId: "echo-1", toolName: "echo", errorText },
      ])
    }
  )

  // Removal proof: drop the warning from executeToolCall in model-loop.ts.
  test("logs a tool failure that is not worded for the model, and not one that is", async () => {
    const warned = spyOn(console, "warn").mockImplementation(() => {})
    const unexpected = new Error("output exceeded the limit")
    try {
      await runModelLoop({
        model: modelFromCalls([
          [
            { type: "stream-start" },
            { type: "tool-call", toolCallId: "echo-1", toolName: "echo", input: '{"value":"a"}' },
            { type: "tool-call", toolCallId: "echo-2", toolName: "echo", input: '{"value":"b"}' },
            finish("tool-calls"),
          ],
          [{ type: "stream-start" }, finish()],
        ]),
        messages: [],
        tools: [
          {
            ...echo,
            async execute(input: { value: string }) {
              throw input.value === "a" ? unexpected : new AgentToolPublicError("a is missing")
            },
            errorText: () => "An error occurred.",
          },
        ],
        maxSteps: 2,
        signal: new AbortController().signal,
      })

      expect(warned.mock.calls).toEqual([
        [expect.stringContaining("Tool 'echo' failed in model call"), unexpected],
      ])
      expect(warned.mock.calls[0]?.[0]).toContain("(tool call 'echo-1')")
    } finally {
      warned.mockRestore()
    }
  })

  // Regression proof: remove the finishReason guard before structured-output parsing.
  test.each(["length", "content-filter", "other", "unknown"] as const)(
    "rejects incomplete structured output even when JSON is valid (%s)",
    async (finishReason) => {
      const calls: ModelCallEndEvent[] = []
      let validations = 0
      await expect(
        runModelLoop({
          model: reportModelCalls(
            modelFromCalls([
              [
                { type: "stream-start" },
                { type: "text-start", id: "text-1" },
                { type: "text-delta", id: "text-1", delta: '{"answer":"yes"}' },
                { type: "text-end", id: "text-1" },
                { type: "finish", finishReason, usage: USAGE },
              ],
            ]),
            (event) => {
              calls.push(event)
            }
          ),
          messages: [],
          maxSteps: 1,
          signal: new AbortController().signal,
          output: {
            name: "answer",
            schema: { type: "object" },
            validate(value) {
              validations += 1
              return value
            },
          },
        })
      ).rejects.toBeInstanceOf(StructuredOutputError)
      expect(validations).toBe(0)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ usage: USAGE })
    }
  )

  // Regression proof: put output publication back inside the tool-error catch.
  test("propagates output publication failure before another model call", async () => {
    const failure = new Error("stream sink unavailable")
    let calls = 0
    const chunks: ModelUiChunk[] = []
    const model = new MockLanguageModel({
      stream: async () => {
        calls += 1
        return streamFromArray([
          { type: "stream-start" },
          { type: "tool-call", toolCallId: "echo-1", toolName: "echo", input: '{"value":"ok"}' },
          finish("tool-calls"),
        ])
      },
    })
    await expect(
      runModelLoop({
        model,
        messages: [],
        tools: [echo],
        maxSteps: 2,
        signal: new AbortController().signal,
        onEvent(chunk) {
          chunks.push(chunk)
          if (chunk.type === "tool-output-available") throw failure
        },
      })
    ).rejects.toBe(failure)
    expect(calls).toBe(1)
    expect(chunks.some((chunk) => chunk.type === "tool-output-error")).toBe(false)
  })

  test("retains native IDs independently of the internal fallback response identity", async () => {
    // Removal proof: omit providerIds from CompletedResponse or onModelCallEnd.
    const calls: ModelCallEndEvent[] = []
    for (const providerIds of [undefined, { generationId: "gen_1", requestId: "req_1" }]) {
      await runModelLoop({
        model: reportModelCalls(
          modelFromCalls([
            [
              { type: "stream-start" },
              { type: "response-metadata", ...(providerIds ? { providerIds } : {}) },
              finish(),
            ],
          ]),
          async (event) => {
            calls.push(event)
          }
        ),
        messages: [],
        maxSteps: 1,
        signal: new AbortController().signal,
      })
    }
    expect(calls[0]?.responseId).toContain(":response")
    expect(calls[0]?.providerIds).toBeUndefined()
    expect(calls[1]?.providerIds).toEqual({ generationId: "gen_1", requestId: "req_1" })
  })
  // Regression proof: omit estimate from onModelCallEnd, or call costEstimator.estimate without
  // its failure boundary; the reported cost alone must not satisfy either row.
  test.each([
    {
      name: "a provider-owned estimate",
      estimate: ({ usage }: { usage: typeof USAGE }) =>
        rateModelCall({
          usage,
          rateCard: {
            currency: "USD",
            input: "1",
            output: "2",
            cacheReadInput: "0.1",
          },
        }),
      expected: { status: "rated", money: { amountNanos: "16200" } },
    },
    {
      name: "an estimation failure",
      estimate: () => {
        throw new Error("unavailable estimator")
      },
      expected: { status: "unpriceable" },
    },
  ])(
    "retains $name alongside completed usage and an inline report",
    async ({ estimate, expected }) => {
      const calls: ModelCallEndEvent[] = []
      const model = Object.assign(
        modelFromCalls([
          [
            { type: "stream-start" },
            {
              type: "finish",
              finishReason: "stop",
              usage: USAGE,
              reportedCost: { money: { currency: "USD", amountNanos: "12" } },
            },
          ],
        ]),
        { costEstimator: { estimate } }
      )
      await runModelLoop({
        model: reportModelCalls(model, (event) => {
          calls.push(event)
        }),
        messages: [],
        maxSteps: 1,
        signal: new AbortController().signal,
      })
      expect(calls[0]).toMatchObject({
        usage: USAGE,
        cost: { status: "reported", money: { amountNanos: "12" } },
        estimate: expected,
      })
    }
  )

  test("forwards and validates per-call output limits", async () => {
    // Regression proof: remove maxOutputTokens from the model.stream request or its validation.
    const model = new MockLanguageModel({
      stream: async (request) => {
        expect(request.maxOutputTokens).toBe(512)
        expect(request.caching).toBe("off")
        return streamFromArray([{ type: "stream-start" }, finish()])
      },
    })
    const input = { model, messages: [], maxSteps: 1, signal: new AbortController().signal }
    await runModelLoop({ ...input, maxOutputTokens: 512, caching: "off" })
    for (const maxOutputTokens of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(runModelLoop({ ...input, maxOutputTokens })).rejects.toThrow(
        "positive safe integer"
      )
    }
  })
  test("streams text and awaits completed-call accounting", async () => {
    const events: ModelUiChunk[] = []
    const calls: ModelCallEndEvent[] = []
    const result = await runModelLoop({
      model: reportModelCalls(
        modelFromCalls([
          [
            { type: "stream-start" },
            { type: "response-metadata", id: "response-1", modelId: "resolved-model" },
            { type: "text-start", id: "answer" },
            { type: "text-delta", id: "answer", delta: "Hello" },
            { type: "text-end", id: "answer" },
            finish(),
          ],
        ]),
        (event) => {
          calls.push(event)
        }
      ),
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      reasoning: "high",
      maxSteps: 4,
      signal: new AbortController().signal,
      onEvent(event) {
        events.push(event)
      },
      generateCallId: () => "call-1",
    })

    expect(result).toMatchObject({
      status: "completed",
      output: "Hello",
      finishReason: "stop",
    })
    expect(events).toEqual([
      { type: "start-step" },
      { type: "text-start", id: "answer" },
      { type: "text-delta", id: "answer", delta: "Hello" },
      { type: "text-end", id: "answer" },
    ])
    expect(calls).toEqual([
      {
        callId: "call-1",
        modelKind: "language",
        providerId: "mock",
        modelId: "mock-model",
        responseId: "response-1",
        responseModelId: "resolved-model",
        usage: USAGE,
        cost: { status: "unpriceable", reason: "missing-rate-card" },
        requestedReasoning: "high",
      },
    ])
  })

  test("assembles fragmented tool JSON, executes tools, and replays results", async () => {
    const requests: unknown[] = []
    const model = new MockLanguageModel({
      stream: async (request) => {
        requests.push(request)
        return requests.length === 1
          ? streamFromArray([
              { type: "stream-start" },
              { type: "tool-input-start", id: "tool-1", toolName: "echo" },
              { type: "tool-input-delta", id: "tool-1", delta: '{"value"' },
              { type: "tool-input-delta", id: "tool-1", delta: ':"hi"}' },
              { type: "tool-input-end", id: "tool-1" },
              finish("tool-calls"),
            ])
          : streamFromArray([
              { type: "stream-start" },
              { type: "text-start", id: "answer" },
              { type: "text-delta", id: "answer", delta: "Echoed hi" },
              { type: "text-end", id: "answer" },
              finish(),
            ])
      },
    })

    const result = await runModelLoop({
      model,
      messages: [{ role: "user", content: [{ type: "text", text: "Echo hi" }] }],
      tools: [echo],
      maxSteps: 4,
      signal: new AbortController().signal,
    })

    expect(result.status).toBe("completed")
    expect(result.steps).toHaveLength(2)
    expect(result.steps[0]?.content).toContainEqual({
      type: "tool-result",
      toolCallId: "tool-1",
      toolName: "echo",
      output: { type: "json", value: { echoed: "hi" } },
    })
    expect(requests[1]).toMatchObject({
      messages: [
        { role: "user" },
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "tool-1" }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "tool-1" }] },
      ],
    })
  })

  // Removal proof: send `tool.inputSchema` alone in runModelLoop's tool specifications, or pass
  // `part.input` to parseInput without coerceToolInput.
  test("asks for strict tools, and parses the arguments as the schema reads them", async () => {
    const requests: LanguageModelRequest["tools"][] = []
    const parsed: unknown[] = []
    const model = new MockLanguageModel({
      stream: async (request) => {
        requests.push(request.tools)
        return requests.length === 1
          ? streamFromArray([
              { type: "stream-start" },
              {
                type: "tool-call",
                toolCallId: "tool-1",
                toolName: "echo",
                input: '{"value":"hi","times":"2","note":null}',
              },
              finish("tool-calls"),
            ])
          : streamFromArray([{ type: "stream-start" }, finish()])
      },
    })
    const tool: ModelTool<{ value: string }> = {
      ...echo,
      strict: true,
      inputSchema: {
        type: "object",
        properties: {
          value: { type: "string" },
          times: { type: "integer" },
          note: { type: "string" },
        },
        required: ["value"],
        additionalProperties: false,
      },
      parseInput(value) {
        parsed.push(value)
        return echo.parseInput(value)
      },
    }

    const result = await runModelLoop({
      model,
      messages: [],
      tools: [tool],
      maxSteps: 2,
      signal: new AbortController().signal,
    })

    expect(result.status).toBe("completed")
    expect(requests[0]?.map(({ name, strict }) => ({ name, strict }))).toEqual([
      { name: "echo", strict: true },
    ])
    expect(parsed).toEqual([{ value: "hi", times: 2 }])
    // The stored call keeps what the model sent, so history replays as it was.
    expect(result.steps[0]?.content).toContainEqual(
      expect.objectContaining({
        type: "tool-call",
        input: { value: "hi", times: "2", note: null },
      })
    )
  })

  // Regression proof: append continuations to the original messages instead of requestMessages.
  test.each(["tool-calls", "pause"] as const)(
    "retains prepared images across %s continuations",
    async (continuation) => {
      const requests: ModelMessage[][] = []
      const image: ModelMessage = {
        role: "user",
        content: [
          { type: "file", data: new URL("data:image/png;base64,aW1hZ2U="), mediaType: "image/png" },
        ],
      }
      const model = new MockLanguageModel({
        stream: async (request) => {
          const stepIndex = requests.length
          requests.push([...request.messages])
          return streamFromArray([
            { type: "stream-start" },
            ...(stepIndex === 0 || (stepIndex === 1 && continuation === "tool-calls")
              ? [
                  {
                    type: "tool-call" as const,
                    toolCallId: `echo-${stepIndex}`,
                    toolName: "echo",
                    input: '{"value":"ok"}',
                  },
                ]
              : []),
            finish(stepIndex === 0 ? "tool-calls" : stepIndex === 1 ? continuation : "stop"),
          ])
        },
      })
      const result = await runModelLoop({
        model,
        messages: [{ role: "user", content: [{ type: "text", text: "Inspect this file." }] }],
        tools: [echo],
        maxSteps: 3,
        signal: new AbortController().signal,
        prepareStep: ({ stepIndex, messages }) =>
          stepIndex === 1 ? { messages: [...messages, image] } : undefined,
      })

      expect(result.status).toBe("completed")
      expect(requests).toHaveLength(3)
      expect(requests[1]?.at(-1)).toEqual(image)
      expect(requests[2]?.slice(0, requests[1]?.length)).toEqual(requests[1])
      expect(requests[2]?.filter((message) => message === image)).toHaveLength(1)
    }
  )

  // Regression proof: move prepareStep outside the abort boundary, or omit its post-await check.
  test.each(["throw", "return"] as const)(
    "retains completed steps when aborted during preparation (%s)",
    async (outcome) => {
      const abort = new AbortController()
      const calls: ModelCallEndEvent[] = []
      let requests = 0
      const model = new MockLanguageModel({
        stream: async () => {
          requests += 1
          return streamFromArray([
            { type: "stream-start" },
            { type: "tool-call", toolCallId: "echo-1", toolName: "echo", input: '{"value":"ok"}' },
            finish("tool-calls"),
          ])
        },
      })
      const result = await runModelLoop({
        model: reportModelCalls(model, (event) => {
          calls.push(event)
        }),
        messages: [],
        tools: [echo],
        maxSteps: 3,
        signal: abort.signal,
        prepareStep: async ({ stepIndex, signal }): Promise<undefined> => {
          if (stepIndex !== 1) return
          abort.abort(new Error("cancelled during projection"))
          if (outcome === "throw") signal.throwIfAborted()
        },
      })

      expect(result).toMatchObject({ status: "aborted", partialContent: [] })
      expect(result.steps).toHaveLength(1)
      expect(result.steps[0]?.content).toContainEqual({
        type: "tool-result",
        toolCallId: "echo-1",
        toolName: "echo",
        output: { type: "json", value: { echoed: "ok" } },
      })
      expect(requests).toBe(1)
      expect(calls).toHaveLength(1)
    }
  )

  test("propagates preparation errors without starting a model call", async () => {
    const failure = new Error("projection unavailable")
    let calls = 0
    await expect(
      runModelLoop({
        model: new MockLanguageModel({
          stream: async () => {
            calls += 1
            return streamFromArray([{ type: "stream-start" }, finish()])
          },
        }),
        messages: [],
        maxSteps: 1,
        signal: new AbortController().signal,
        prepareStep: () => {
          throw failure
        },
      })
    ).rejects.toBe(failure)
    expect(calls).toBe(0)
  })

  test("executes parallel read-only tools but preserves model call order", async () => {
    const releases = new Map<string, () => void>()
    const bothStarted = Promise.withResolvers<void>()
    const completion: string[] = []
    const parallelTool: ModelTool<{ value: string }> = {
      ...echo,
      readOnly: true,
      async execute(input) {
        await new Promise<void>((resolve) => {
          releases.set(input.value, resolve)
          if (releases.size === 2) bothStarted.resolve()
        })
        completion.push(input.value)
        return { echoed: input.value }
      },
    }
    const run = runModelLoop({
      model: modelFromCalls([
        [
          { type: "stream-start" },
          {
            type: "tool-call",
            toolCallId: "first",
            toolName: "echo",
            input: '{"value":"first"}',
          },
          {
            type: "tool-call",
            toolCallId: "second",
            toolName: "echo",
            input: '{"value":"second"}',
          },
          finish("tool-calls"),
        ],
        [
          { type: "stream-start" },
          { type: "text-start", id: "done" },
          { type: "text-delta", id: "done", delta: "done" },
          { type: "text-end", id: "done" },
          finish(),
        ],
      ]),
      messages: [{ role: "user", content: [{ type: "text", text: "Both" }] }],
      tools: [parallelTool],
      maxSteps: 3,
      signal: new AbortController().signal,
    })
    await bothStarted.promise
    releases.get("second")?.()
    releases.get("first")?.()
    const result = await run

    expect(completion).toEqual(["second", "first"])
    expect(result.steps[0]?.content.filter((part) => part.type === "tool-result")).toEqual([
      expect.objectContaining({ toolCallId: "first" }),
      expect.objectContaining({ toolCallId: "second" }),
    ])
  })

  // Reproduce: run every call of the step at once (Promise.all over localCalls); the change then
  // starts beside the reads, and the read after it starts before it ends.
  test("runs a step's calls in order, its read-only ones together", async () => {
    const log: string[] = []
    const bothRead = Promise.withResolvers<void>()
    let reading = 0
    const tool = (name: string, readOnly: boolean): ModelTool<{ value: string }> => ({
      ...echo,
      name,
      readOnly,
      async execute(input) {
        log.push(`start ${input.value}`)
        // The first two reads end only once both started: they run together.
        if (readOnly && ++reading <= 2) {
          if (reading === 2) bothRead.resolve()
          await bothRead.promise
        }
        log.push(`end ${input.value}`)
        return { echoed: input.value }
      },
    })
    const call = (toolName: string, value: string): LanguageModelStreamEvent => ({
      type: "tool-call",
      toolCallId: value,
      toolName,
      input: JSON.stringify({ value }),
    })

    const result = await runModelLoop({
      model: modelFromCalls([
        [
          { type: "stream-start" },
          call("look", "a"),
          call("look", "b"),
          call("change", "c"),
          call("look", "d"),
          finish("tool-calls"),
        ],
        [{ type: "stream-start" }, finish()],
      ]),
      messages: [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools: [tool("look", true), tool("change", false)],
      maxSteps: 3,
      signal: new AbortController().signal,
    })

    expect(log).toEqual([
      "start a",
      "start b",
      "end a",
      "end b",
      "start c",
      "end c",
      "start d",
      "end d",
    ])
    expect(
      result.steps[0]?.content.flatMap((part) =>
        part.type === "tool-result" ? [part.toolCallId] : []
      )
    ).toEqual(["a", "b", "c", "d"])
  })

  // Reproduce: drop the `signal.aborted` check at the top of executeToolCall; the second change
  // then runs after the run stopped.
  test("starts no call once the run has stopped", async () => {
    const controller = new AbortController()
    const ran: string[] = []
    const change: ModelTool<{ value: string }> = {
      ...echo,
      async execute(input) {
        ran.push(input.value)
        controller.abort()
        return { echoed: input.value }
      },
    }

    const result = await runModelLoop({
      model: modelFromCalls([
        [
          { type: "stream-start" },
          { type: "tool-call", toolCallId: "a", toolName: "echo", input: '{"value":"a"}' },
          { type: "tool-call", toolCallId: "b", toolName: "echo", input: '{"value":"b"}' },
          finish("tool-calls"),
        ],
      ]),
      messages: [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools: [change],
      maxSteps: 3,
      signal: controller.signal,
    })

    expect(ran).toEqual(["a"])
    expect(result.status).toBe("aborted")
    expect(result.steps[0]?.content.at(-1)).toMatchObject({
      type: "tool-result",
      toolCallId: "b",
      output: { type: "error-text", value: "The run stopped before this call started." },
    })
  })

  // Guard proof: call `onToolCalls` after `executeToolCalls` in `runModelLoop`, and nobody knows of
  // a call that is still running; drop its read-only check, and a step that only reads is told too.
  test("tells of a step's calls before they run, unless they only read", async () => {
    const order: string[] = []
    const tool = (name: string, readOnly: boolean): ModelTool<{ value: string }> => ({
      ...echo,
      name,
      readOnly,
      async execute(input) {
        order.push(`run ${name}`)
        return input.value
      },
    })
    const calls = (...names: string[]): LanguageModelStreamEvent[] => [
      { type: "stream-start" },
      ...names.map((toolName, index) => ({
        type: "tool-call" as const,
        toolCallId: `${toolName}-${index}`,
        toolName,
        input: '{"value":"a"}',
      })),
      finish("tool-calls"),
    ]

    await runModelLoop({
      model: modelFromCalls([calls("read"), calls("read", "send")]),
      messages: [{ role: "user", content: [{ type: "text", text: "Go" }] }],
      tools: [tool("read", true), tool("send", false)],
      maxSteps: 2,
      signal: new AbortController().signal,
      onToolCalls: (step, index) => {
        order.push(`asked ${index}: ${step.content.map((part) => part.type)}`)
      },
      onStepEnd: (step, index) => {
        order.push(`ended ${index}: ${step.content.length}`)
      },
    })

    expect(order).toEqual([
      "run read",
      "ended 0: 2",
      "asked 1: tool-call,tool-call",
      "run read",
      "run send",
      "ended 1: 4",
    ])
  })

  // Guard proof: drop the `pauseAfterStep` check from the tool branch of `runModelLoop`; the
  // loop calls the model a second time and completes instead of pausing.
  test("pauses after a step that ran tools, once its tools and onStepEnd settled", async () => {
    let calls = 0
    const order: string[] = []
    const model = new MockLanguageModel({
      stream: async () => {
        calls += 1
        return streamFromArray([
          { type: "stream-start" },
          { type: "tool-call", toolCallId: "a", toolName: "echo", input: '{"value":"a"}' },
          { type: "tool-call", toolCallId: "b", toolName: "echo", input: '{"value":"b"}' },
          finish("tool-calls"),
        ])
      },
    })

    const result = await runModelLoop({
      model,
      messages: [{ role: "user", content: [{ type: "text", text: "Both" }] }],
      tools: [echo],
      maxSteps: 3,
      signal: new AbortController().signal,
      onStepEnd: () => {
        order.push("step-end")
      },
      pauseAfterStep: async (step) => {
        order.push(`pause?${step.content.filter((part) => part.type === "tool-result").length}`)
        return true
      },
    })

    expect(calls).toBe(1)
    expect(order).toEqual(["step-end", "pause?2"])
    expect(result.status).toBe("paused")
    expect(result.steps).toHaveLength(1)
  })

  test("is not asked to pause after a step without tools", async () => {
    let asked = 0
    const result = await runModelLoop({
      model: modelFromCalls([
        [
          { type: "stream-start" },
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "done" },
          { type: "text-end", id: "t" },
          finish(),
        ],
      ]),
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      tools: [echo],
      maxSteps: 3,
      signal: new AbortController().signal,
      pauseAfterStep: () => {
        asked += 1
        return true
      },
    })

    expect(result.status).toBe("completed")
    expect(asked).toBe(0)
  })

  // Guard proof: drop the `beforeComplete` check from the answer branch of `runModelLoop`; the
  // loop completes with the first answer after one call.
  test("adds a step after an answer when beforeComplete has messages for it", async () => {
    const requests: (readonly ModelMessage[])[] = []
    const answers = ["draft", "final"]
    const model = new MockLanguageModel({
      stream: async (request) => {
        requests.push(request.messages)
        const text = answers[requests.length - 1] ?? "extra"
        return streamFromArray([
          { type: "stream-start" },
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: text },
          { type: "text-end", id: "t" },
          finish(),
        ])
      },
    })
    const followUp: ModelMessage = { role: "user", content: [{ type: "text", text: "Also X." }] }
    const indexes: number[] = []
    let asked = 0

    const result = await runModelLoop({
      model,
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      maxSteps: 3,
      signal: new AbortController().signal,
      beforeComplete: (_step, stepIndex) => {
        asked += 1
        indexes.push(stepIndex)
        return asked === 1 ? [followUp] : undefined
      },
    })

    expect(result).toMatchObject({ status: "completed", output: "final" })
    expect(result.steps).toHaveLength(2)
    expect(indexes).toEqual([0, 1])
    expect(requests[1]).toEqual([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
      { role: "assistant", content: [{ type: "text", text: "draft" }] },
      followUp,
    ])
  })

  test("is not asked for more after the last step", async () => {
    let asked = 0
    const result = await runModelLoop({
      model: modelFromCalls([
        [
          { type: "stream-start" },
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: "done" },
          { type: "text-end", id: "t" },
          finish(),
        ],
      ]),
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      maxSteps: 1,
      signal: new AbortController().signal,
      beforeComplete: () => {
        asked += 1
        return [{ role: "user", content: [{ type: "text", text: "More." }] }]
      },
    })

    expect(result).toMatchObject({ status: "completed", output: "done" })
    expect(asked).toBe(0)
  })

  // Removal proof: drop `stepLimitReached` from the loop's last return; the first expectation fails.
  test("says it stopped at the step limit only when the model had not answered", async () => {
    const toolCall: LanguageModelStreamEvent[] = [
      { type: "stream-start" },
      { type: "tool-call", toolCallId: "call", toolName: "echo", input: '{"value":"again"}' },
      finish("tool-calls"),
    ]
    const answer: LanguageModelStreamEvent[] = [
      { type: "stream-start" },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "done" },
      { type: "text-end", id: "t" },
      finish(),
    ]

    const stopped = await runModelLoop({
      model: modelFromCalls([toolCall, toolCall, answer]),
      messages: [],
      tools: [echo],
      maxSteps: 2,
      signal: new AbortController().signal,
    })
    expect(stopped).toMatchObject({ status: "completed", stepLimitReached: true })
    expect(stopped.steps).toHaveLength(2)

    const answered = await runModelLoop({
      model: modelFromCalls([toolCall, answer]),
      messages: [],
      tools: [echo],
      maxSteps: 2,
      signal: new AbortController().signal,
    })
    expect(answered).toMatchObject({ status: "completed", output: "done" })
    expect(answered).not.toHaveProperty("stepLimitReached")
  })

  test("returns coherent partial text when aborted mid-stream", async () => {
    const abort = new AbortController()
    const model = new MockLanguageModel({
      stream: async () => ({
        events: (async function* () {
          yield { type: "stream-start" } as const
          yield { type: "text-start", id: "answer" } as const
          yield { type: "text-delta", id: "answer", delta: "partial" } as const
          abort.abort()
          await Promise.resolve()
        })(),
      }),
    })
    const result = await runModelLoop({
      model,
      messages: [],
      maxSteps: 1,
      signal: abort.signal,
    })

    expect(result).toEqual({
      status: "aborted",
      steps: [],
      partialContent: [{ type: "text", text: "partial" }],
    })
  })

  test("accounts accepted interrupted streams as unknown instead of free", async () => {
    // Removal proof: record only after accumulator.complete(); none of these calls are preserved.
    for (const end of ["abort", "error", "eof"] as const) {
      const abort = new AbortController()
      const calls: ModelCallEndEvent[] = []
      const model = new MockLanguageModel({
        stream: async () => ({
          events: (async function* () {
            yield { type: "stream-start" } as const
            yield {
              type: "response-metadata",
              providerIds: { requestId: "req-partial" },
              modelId: "served",
            } as const
            if (end === "abort") abort.abort()
            if (end === "error") throw new Error("connection lost")
          })(),
        }),
      })
      const result = runModelLoop({
        model: reportModelCalls(model, async (event) => {
          calls.push(event)
        }),
        messages: [],
        maxSteps: 1,
        signal: abort.signal,
      })
      if (end === "abort") expect((await result).status).toBe("aborted")
      else
        await expect(result).rejects.toThrow(end === "error" ? "connection lost" : "finish event")
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({
        providerIds: { requestId: "req-partial" },
        responseModelId: "served",
        usage: {},
        cost: { status: "unpriceable", reason: "missing-usage" },
      })
    }
  })

  test("accounts a finished response when cancellation races with stream teardown", async () => {
    const abort = new AbortController()
    const calls: ModelCallEndEvent[] = []
    const model = new MockLanguageModel({
      stream: async () => ({
        events: (async function* () {
          yield { type: "stream-start" } as const
          yield { type: "text-start", id: "answer" } as const
          yield { type: "text-delta", id: "answer", delta: "complete" } as const
          yield { type: "text-end", id: "answer" } as const
          yield finish()
          abort.abort()
          throw new DOMException("Aborted", "AbortError")
        })(),
      }),
    })

    const result = await runModelLoop({
      model: reportModelCalls(model, (event) => {
        calls.push(event)
      }),
      messages: [],
      maxSteps: 1,
      signal: abort.signal,
      generateCallId: () => "call-raced-abort",
    })

    expect(result).toEqual({
      status: "aborted",
      steps: [],
      partialContent: [{ type: "text", text: "complete" }],
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.usage).toEqual(USAGE)
  })

  test("accounts a finished response before rejecting a post-finish protocol error", async () => {
    const calls: ModelCallEndEvent[] = []
    const model = new MockLanguageModel({
      stream: async () => ({
        events: (async function* () {
          yield { type: "stream-start" } as const
          yield finish()
          yield { type: "text-start", id: "too-late" } as const
        })(),
      }),
    })

    await expect(
      runModelLoop({
        model: reportModelCalls(model, (event) => {
          calls.push(event)
        }),
        messages: [],
        maxSteps: 1,
        signal: new AbortController().signal,
        generateCallId: () => "call-post-finish-error",
      })
    ).rejects.toThrow("after stream finish")

    expect(calls).toHaveLength(1)
    expect(calls[0]?.usage).toEqual(USAGE)
  })

  test.each([true, false])(
    "sends the same semantic response format when nativeStructuredOutput is %p",
    async (nativeStructuredOutput) => {
      let toolNames: readonly string[] = []
      let responseFormat: unknown
      const schema = {
        type: "object",
        properties: { answer: { type: "string" } },
        required: ["answer"],
      }
      const model = new MockLanguageModel({
        capabilities: { ...MOCK_DEFINITION.capabilities, nativeStructuredOutput },
        stream: async (request) => {
          toolNames = request.tools.map((tool) => tool.name)
          responseFormat = request.responseFormat
          return streamFromArray([
            { type: "stream-start" },
            { type: "text-start", id: "json" },
            { type: "text-delta", id: "json", delta: '{"answer":"yes"}' },
            { type: "text-end", id: "json" },
            finish(),
          ])
        },
      })
      const result = await runModelLoop({
        model,
        messages: [],
        output: {
          name: "answer",
          schema,
          validate(value) {
            if (
              typeof value !== "object" ||
              value === null ||
              typeof (value as { answer?: unknown }).answer !== "string"
            ) {
              throw new TypeError("answer must be a string")
            }
            return value as { answer: string }
          },
        },
        maxSteps: 1,
        signal: new AbortController().signal,
      })

      expect(toolNames).toEqual([])
      expect(responseFormat).toEqual({ type: "json", name: "answer", schema })
      expect(result).toMatchObject({ status: "completed", output: { answer: "yes" } })
    }
  )

  test("rejects incomplete streams and invalid structured output", async () => {
    await expect(
      runModelLoop({
        model: modelFromCalls([[{ type: "stream-start" }]]),
        messages: [],
        maxSteps: 1,
        signal: new AbortController().signal,
      })
    ).rejects.toBeInstanceOf(ModelStreamError)

    let structuredError: unknown
    try {
      await runModelLoop({
        model: modelFromCalls([
          [
            { type: "stream-start" },
            { type: "response-metadata", id: "response-bad", modelId: "resolved-bad" },
            { type: "text-start", id: "bad" },
            { type: "text-delta", id: "bad", delta: "not-json" },
            { type: "text-end", id: "bad" },
            finish(),
          ],
        ]),
        messages: [],
        output: {
          name: "answer",
          schema: { type: "object" },
          validate: (value) => value,
        },
        maxSteps: 1,
        signal: new AbortController().signal,
        generateCallId: () => "call-bad",
      })
    } catch (error) {
      structuredError = error
    }
    expect(structuredError).toBeInstanceOf(StructuredOutputError)
    expect(structuredError).toMatchObject({
      text: "not-json",
      providerId: "mock",
      modelId: "mock-model",
      responseId: "response-bad",
      responseModelId: "resolved-bad",
      finishReason: "stop",
      usage: USAGE,
    })
  })

  test("rejects a model whose synchronous definition has a different identity", async () => {
    await expect(
      runModelLoop({
        model: {
          providerId: "mock",
          modelId: "requested",
          definition: {
            kind: "language",
            providerId: "mock",
            modelId: "different",
            capabilities: {},
          },
          stream: async () => streamFromArray([]),
        },
        messages: [],
        maxSteps: 1,
        signal: new AbortController().signal,
      })
    ).rejects.toThrow("different identity")
  })
})

describe("a model call that goes quiet", () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  /** Settles with `gate`, or rejects as a provider's stream does once its request is aborted. */
  function until(gate: Promise<void>, signal: AbortSignal): Promise<void> {
    return Promise.race([
      gate,
      new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      }),
    ])
  }

  // Removal proof: race the provider without the silence in withinIdle; the call then waits forever
  // and the test times out.
  test("fails once the model sends nothing for MODEL_CALL_IDLE_MS, and records it", async () => {
    jest.useFakeTimers()
    const quiet = Promise.withResolvers<void>()
    const model = new MockLanguageModel({
      stream: async ({ signal }) => ({
        events: (async function* () {
          yield { type: "stream-start" } as const
          quiet.resolve()
          await until(new Promise<void>(() => {}), signal)
        })(),
      }),
    })

    const recorded: ModelCallEndEvent[] = []
    const result = runModelLoop({
      model: reportModelCalls(model, (event) => {
        recorded.push(event)
      }),
      messages: [],
      signal: new AbortController().signal,
    }).catch((error: unknown) => error)
    await quiet.promise
    jest.advanceTimersByTime(MODEL_CALL_IDLE_MS)

    const error = await result
    expect(error).toBeInstanceOf(ModelStreamError)
    expect((error as Error).message).toBe("[SixbModels] The model sent nothing for 10 minutes.")
    expect(recorded).toMatchObject([{ cost: { status: "unpriceable", reason: "missing-usage" } }])
  })

  // Removal proof: time the whole stream in withinIdle rather than each event; the two quiet
  // stretches add up past the limit.
  test("counts the quiet from the model's last event", async () => {
    jest.useFakeTimers()
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const
    const reached = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const
    const model = new MockLanguageModel({
      stream: async ({ signal }) => ({
        events: (async function* () {
          yield { type: "stream-start" } as const
          reached[0].resolve()
          await until(gates[0].promise, signal)
          yield { type: "text-start", id: "text" } as const
          yield { type: "text-delta", id: "text", delta: "done" } as const
          reached[1].resolve()
          await until(gates[1].promise, signal)
          yield { type: "text-end", id: "text" } as const
          yield finish()
        })(),
      }),
    })

    const result = runModelLoop({
      model: reportModelCalls(model, () => {}),
      messages: [],
      signal: new AbortController().signal,
    }).catch((error: unknown) => error)
    await reached[0].promise
    jest.advanceTimersByTime(MODEL_CALL_IDLE_MS - 1)
    gates[0].resolve()
    await reached[1].promise
    jest.advanceTimersByTime(MODEL_CALL_IDLE_MS - 1)
    gates[1].resolve()

    expect(await result).toMatchObject({ status: "completed", output: "done" })
  })

  test("runs until the model answers when no step limit is given", async () => {
    let calls = 0
    const model = new MockLanguageModel({
      stream: async () => {
        calls += 1
        return streamFromArray(
          calls <= 150
            ? [
                { type: "stream-start" },
                {
                  type: "tool-call",
                  toolCallId: `call-${calls}`,
                  toolName: "echo",
                  input: '{"value":"again"}',
                },
                finish("tool-calls"),
              ]
            : [
                { type: "stream-start" },
                { type: "text-start", id: "text" },
                { type: "text-delta", id: "text", delta: "done" },
                { type: "text-end", id: "text" },
                finish(),
              ]
        )
      },
    })

    const result = await runModelLoop({
      model,
      messages: [],
      tools: [echo],
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({ status: "completed", output: "done" })
    expect(result.steps).toHaveLength(151)
  })
})

describe("a model call its reader does not finish", () => {
  /** A provider whose stream waits until its request is aborted, and says when it was. */
  function waitingModel() {
    const aborted = Promise.withResolvers<void>()
    const waiting = Promise.withResolvers<void>()
    const model = new MockLanguageModel({
      stream: async ({ signal }) => {
        signal.addEventListener("abort", () => aborted.resolve(), { once: true })
        return {
          events: (async function* () {
            yield { type: "stream-start" } as const
            waiting.resolve()
            await new Promise((_, reject) => {
              signal.addEventListener("abort", () => reject(signal.reason), { once: true })
            })
          })(),
        }
      },
    })
    return { model, aborted: aborted.promise, waiting: waiting.promise }
  }

  // Removal proof: return reportedEvents as an async generator again; a reader that lets the call
  // go before its first event never runs its `finally`, and the call is never recorded.
  test("is recorded, and its request stopped, when let go before its first event", async () => {
    const { model, aborted } = waitingModel()
    const recorded: ModelCallEndEvent[] = []
    const reporting = reportModelCalls(model, (event) => {
      recorded.push(event)
    })

    const stream = await reporting.stream({
      callId: "call-1",
      messages: [],
      tools: [],
      signal: new AbortController().signal,
    })
    await stream.events[Symbol.asyncIterator]().return?.()

    expect(recorded).toMatchObject([
      { callId: "call-1", cost: { status: "unpriceable", reason: "missing-usage" } },
    ])
    await aborted
  })

  // Removal proof: drop the ModelUsageRecordingError check in runModelLoop's catch; the loop
  // returns `aborted`, and the run that could not record its call ends cancelled.
  test("fails the loop with a record that failed while it was cancelled", async () => {
    const { model, waiting } = waitingModel()
    const cancel = new AbortController()
    const failed = new ModelUsageRecordingError("exec-1", "call-1")
    const result = runModelLoop({
      model: reportModelCalls(model, () => {
        throw failed
      }),
      messages: [],
      signal: cancel.signal,
    }).catch((error: unknown) => error)
    await waiting

    cancel.abort()

    expect(await result).toBe(failed)
  })

  test("says so when recording a call its reader broke off from fails", async () => {
    const { model } = waitingModel()
    const failure = new Error("ledger down")
    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      const stream = await reportModelCalls(model, () => {
        throw failure
      }).stream({ callId: "call-1", messages: [], tools: [], signal: new AbortController().signal })

      const iterator = stream.events[Symbol.asyncIterator]()
      await iterator.next()

      expect(await iterator.return?.().catch((error: unknown) => error)).toBe(failure)
      expect(logged).toHaveBeenCalledWith(
        "[SixbModels] Model call 'call-1' ended early, and recording it failed.",
        failure
      )
    } finally {
      logged.mockRestore()
    }
  })
})

describe("a rejected model call", () => {
  // Reproduce: drop the recoverStep call in runModelLoop (throw failure.error at once); the
  // rejected call then fails the loop instead of being asked again with the shorter request.
  test("asks a rejected call again, once, with the request recoverStep makes of it", async () => {
    const overflow = new Error("[test] Input exceeds the context window.")
    const requests: (readonly ModelMessage[])[] = []
    const recoveries: { stepIndex: number; error: unknown; steps: number }[] = []
    let calls = 0
    const model = new MockLanguageModel({
      stream: async (request) => {
        requests.push(request.messages)
        calls += 1
        if (calls === 2) throw overflow
        return streamFromArray(
          calls === 1
            ? [
                { type: "stream-start" },
                { type: "tool-call", toolCallId: "call", toolName: "echo", input: '{"value":"a"}' },
                finish("tool-calls"),
              ]
            : [
                { type: "stream-start" },
                { type: "text-start", id: "answer" },
                { type: "text-delta", id: "answer", delta: "Done." },
                { type: "text-end", id: "answer" },
                finish(),
              ]
        )
      },
    })
    const shorter: ModelMessage[] = [{ role: "user", content: [{ type: "text", text: "Short." }] }]

    const result = await runModelLoop({
      model,
      messages: [{ role: "user", content: [{ type: "text", text: "Long." }] }],
      tools: [echo],
      signal: new AbortController().signal,
      recoverStep: ({ stepIndex, error, steps }) => {
        recoveries.push({ stepIndex, error, steps: steps.length })
        return { messages: shorter }
      },
    })

    expect(result).toMatchObject({ status: "completed", output: "Done." })
    expect(recoveries).toEqual([{ stepIndex: 1, error: overflow, steps: 1 }])
    expect(requests).toHaveLength(3)
    expect(requests[2]).toEqual(shorter)
    // The step after the one asked again goes on from the shorter request.
    expect(result.steps).toHaveLength(2)
  })

  // Reproduce: let recoverStep run on every attempt in runModelLoop; the call is then asked a
  // third time, which answers.
  test("fails with the second rejection of a call asked again", async () => {
    let calls = 0
    let recoveries = 0
    const model = new MockLanguageModel({
      stream: async () => {
        calls += 1
        if (calls <= 2) throw new Error(`[test] rejected ${calls}`)
        return streamFromArray([{ type: "stream-start" }, finish()])
      },
    })

    const error = await runModelLoop({
      model,
      messages: [],
      signal: new AbortController().signal,
      recoverStep: ({ messages }) => {
        recoveries += 1
        return { messages }
      },
    }).catch((error: unknown) => error)

    expect(error).toMatchObject({ message: "[test] rejected 2" })
    expect(calls).toBe(2)
    expect(recoveries).toBe(1)
  })

  test("fails with the rejection when recoverStep makes no request", async () => {
    let calls = 0
    const model = new MockLanguageModel({
      stream: async () => {
        calls += 1
        throw new Error("[test] rejected")
      },
    })

    const error = await runModelLoop({
      model,
      messages: [],
      signal: new AbortController().signal,
      recoverStep: () => undefined,
    }).catch((error: unknown) => error)

    expect(error).toMatchObject({ message: "[test] rejected" })
    expect(calls).toBe(1)
  })

  /** A call that streams a partial answer, then finds the context window filled. */
  function windowFilled(text: string): LanguageModelStreamEvent[] {
    return [
      { type: "stream-start" },
      { type: "text-start", id: "answer" },
      { type: "text-delta", id: "answer", delta: text },
      { type: "text-end", id: "answer" },
      {
        type: "finish",
        finishReason: "length",
        rawFinishReason: "model_context_window_exceeded",
        contextWindowExceeded: true,
        usage: USAGE,
      },
    ]
  }

  // Reproduce: throw `failure.error` where runModelLoop throws `call.failure.error`; a caller that
  // cannot compact then loses an answer the window cut, which it was billed for.
  test("ends with an answer the window cut short when nothing asks it again", async () => {
    const result = await runModelLoop({
      model: modelFromCalls([windowFilled("Partial.")]),
      messages: [],
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({
      status: "completed",
      output: "Partial.",
      finishReason: "length",
    })
  })

  // Reproduce: leave out the start-step retry chunk in runModelLoop; the reader then keeps the
  // first attempt's text above the answer.
  test("asks again an answer the window cut short, and tells the reader to drop it", async () => {
    const chunks: ModelUiChunk[] = []
    const recoveries: unknown[] = []
    const result = await runModelLoop({
      model: modelFromCalls([
        windowFilled("Partial."),
        [
          { type: "stream-start" },
          { type: "text-start", id: "answer" },
          { type: "text-delta", id: "answer", delta: "Whole." },
          { type: "text-end", id: "answer" },
          finish(),
        ],
      ]),
      messages: [{ role: "user", content: [{ type: "text", text: "Long." }] }],
      signal: new AbortController().signal,
      onEvent: (chunk) => {
        chunks.push(chunk)
      },
      recoverStep: ({ error, usage, messages }) => {
        recoveries.push({ error, usage })
        return { messages }
      },
    })

    expect(result).toMatchObject({ status: "completed", output: "Whole." })
    expect(recoveries).toEqual([
      { error: expect.objectContaining({ reason: "context-window-exceeded" }), usage: USAGE },
    ])
    const retry = chunks.findIndex((chunk) => chunk.type === "start-step" && chunk.retry)
    expect(retry).toBeGreaterThan(chunks.findIndex((chunk) => chunk.type === "text-delta"))
    expect(chunks.slice(retry + 1)).toContainEqual({
      type: "text-delta",
      id: "answer",
      delta: "Whole.",
    })
  })

  test("ends with the second answer the window cut short", async () => {
    const result = await runModelLoop({
      model: modelFromCalls([windowFilled("First."), windowFilled("Second.")]),
      messages: [],
      signal: new AbortController().signal,
      recoverStep: ({ messages }) => ({ messages }),
    })

    expect(result).toMatchObject({ status: "completed", output: "Second.", finishReason: "length" })
  })

  // Reproduce: treat an abort error as a cancel only while the loop's signal is aborted in
  // callModel; the loop then reads the stream that never started and fails with "Stream did not
  // start", hiding the abort.
  test("ends as stopped when a call fails with an abort error of its own", async () => {
    const result = await runModelLoop({
      model: new MockLanguageModel({
        stream: async () => {
          throw new DOMException("The provider's request was aborted.", "AbortError")
        },
      }),
      messages: [],
      signal: new AbortController().signal,
      recoverStep: ({ messages }) => ({ messages }),
    })

    expect(result).toMatchObject({ status: "aborted" })
  })
})

describe("an interrupted model call", () => {
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  /** What Bun's fetch throws when the provider's connection resets. */
  function connectionReset(): TypeError {
    return Object.assign(new TypeError("ECONNRESET: The socket connection was closed."), {
      code: "ECONNRESET",
    })
  }

  function answer(text: string): LanguageModelStreamEvent[] {
    return [
      { type: "stream-start" },
      { type: "text-start", id: "answer" },
      { type: "text-delta", id: "answer", delta: text },
      { type: "text-end", id: "answer" },
      finish(),
    ]
  }

  /** A stream that hands on `events`, then loses its connection. */
  function lostAfter(events: readonly LanguageModelStreamEvent[]) {
    return {
      events: (async function* () {
        yield* events
        throw connectionReset()
      })(),
    }
  }

  /**
   * Fake timers, and each pause the loop makes before it asks a lost call again, as the warning it
   * logs announces it.
   */
  function pauses() {
    jest.useFakeTimers()
    const announced = [Promise.withResolvers<void>()]
    spyOn(console, "warn").mockImplementation(() => {
      announced.at(-1)!.resolve()
      announced.push(Promise.withResolvers<void>())
    })

    return {
      /** Settles once the loop announces its pause number `pause`, counted from 0. */
      announced: (pause: number) => announced[pause]!.promise,

      /** Settles with the loop's end, waiting out each pause it makes on the way. */
      async outlast<T>(running: Promise<T>): Promise<T> {
        for (let pause = 0; ; pause += 1) {
          const paused = await Promise.race([
            announced[pause]!.promise.then(() => true),
            running.then(() => false),
          ])
          if (!paused) return running
          jest.advanceTimersByTime(MODEL_CALL_RETRY.maxMs)
        }
      },
    }
  }

  // Reproduce: drop the connectionLost retry in runModelLoop; the reset then fails the loop.
  test.each([
    ["Bun's reset", connectionReset()],
    [
      "Node's closed socket",
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
      }),
    ],
  ])(
    "asks again, as a new call, a call that lost its connection before it answered (%s)",
    async (_, lost) => {
      const time = pauses()
      const callIds: string[] = []
      const model = new MockLanguageModel({
        stream: async ({ callId }) => {
          callIds.push(callId)
          if (callIds.length === 1) throw lost
          return streamFromArray(answer("Done."))
        },
      })
      const chunks: ModelUiChunk[] = []
      let generated = 0

      const result = await time.outlast(
        runModelLoop({
          model,
          messages: [],
          signal: new AbortController().signal,
          onEvent: (chunk) => {
            chunks.push(chunk)
          },
          generateCallId: () => `call-${++generated}`,
        })
      )

      expect(result).toMatchObject({ status: "completed", output: "Done." })
      expect(callIds).toEqual(["call-1", "call-2"])
      // Nothing streamed, so the reader has nothing to drop.
      expect(chunks.some((chunk) => chunk.type === "start-step" && chunk.retry)).toBe(false)
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringMatching(/^\[SixbModels\] Model call 'call-1' was interrupted/),
        lost
      )
    }
  )

  // Reproduce: leave out the start-step retry chunk on a lost connection in runModelLoop; the
  // reader then keeps the lost call's text above the answer.
  test("drops what a call streamed before its connection dropped, and runs its tools once", async () => {
    const time = pauses()
    let calls = 0
    let executed = 0
    const model = new MockLanguageModel({
      stream: async () => {
        calls += 1
        const check: LanguageModelStreamEvent[] = [
          { type: "stream-start" },
          { type: "text-start", id: "intro" },
          { type: "text-delta", id: "intro", delta: `Checking (${calls}).` },
          { type: "text-end", id: "intro" },
          {
            type: "tool-call",
            toolCallId: `echo-${calls}`,
            toolName: "echo",
            input: '{"value":"a"}',
          },
        ]
        if (calls === 1) return lostAfter(check)
        if (calls === 2) return streamFromArray([...check, finish("tool-calls")])
        return streamFromArray(answer("Done."))
      },
    })
    const chunks: ModelUiChunk[] = []
    const recorded: ModelCallEndEvent[] = []

    const result = await time.outlast(
      runModelLoop({
        model: reportModelCalls(model, (event) => {
          recorded.push(event)
        }),
        messages: [],
        tools: [
          {
            ...echo,
            execute: async (input: { value: string }) => {
              executed += 1
              return { echoed: input.value }
            },
          },
        ],
        signal: new AbortController().signal,
        onEvent: (chunk) => {
          chunks.push(chunk)
        },
      })
    )

    expect(result).toMatchObject({ status: "completed", output: "Done." })
    expect(executed).toBe(1)
    expect(result.steps[0]?.content).toContainEqual(
      expect.objectContaining({ type: "tool-call", toolCallId: "echo-2" })
    )

    // The reader is told to drop the lost call's text before the new call streams.
    const retry = chunks.findIndex((chunk) => chunk.type === "start-step" && chunk.retry)
    const deltas = chunks.flatMap((chunk) => (chunk.type === "text-delta" ? [chunk.delta] : []))
    expect(retry).toBeGreaterThan(
      chunks.findIndex((chunk) => chunk.type === "text-delta" && chunk.delta === "Checking (1).")
    )
    expect(deltas).toEqual(["Checking (1).", "Checking (2).", "Done."])

    // The lost call is recorded with its usage unknown, never free; the others with theirs.
    expect(recorded.map((call) => call.usage)).toEqual([{}, USAGE, USAGE])
    expect(recorded[0]?.cost).toEqual({ status: "unpriceable", reason: "missing-usage" })
  })

  // Reproduce: drop the `interrupted` reason from modelCallInterrupted; a provider that broke off
  // its answer then fails the run.
  test.each([
    [
      "an error event saying it is overloaded",
      (events: readonly LanguageModelStreamEvent[]) =>
        streamFromArray([
          ...events,
          {
            type: "error",
            error: new ModelProviderError("[test] Overloaded.", "mock", "mock-model", {
              code: "overloaded_error",
              reason: "interrupted",
            }),
          },
        ]),
    ],
    [
      "a stream closed before its end",
      (events: readonly LanguageModelStreamEvent[]) => ({
        events: (async function* () {
          yield* events
          throw new ModelProviderError("[test] Stream ended early.", "mock", "mock-model", {
            reason: "interrupted",
          })
        })(),
      }),
    ],
  ])(
    "asks again a call its provider interrupted with %s, its text dropped",
    async (_, interrupt) => {
      const time = pauses()
      let calls = 0
      const model = new MockLanguageModel({
        stream: async () => {
          calls += 1
          return calls === 1
            ? interrupt(answer("Half").slice(0, 3))
            : streamFromArray(answer("Whole."))
        },
      })
      const chunks: ModelUiChunk[] = []

      const result = await time.outlast(
        runModelLoop({
          model,
          messages: [],
          signal: new AbortController().signal,
          onEvent: (chunk) => {
            chunks.push(chunk)
          },
        })
      )

      expect(result).toMatchObject({ status: "completed", output: "Whole." })
      expect(calls).toBe(2)
      const retry = chunks.findIndex((chunk) => chunk.type === "start-step" && chunk.retry)
      expect(retry).toBeGreaterThan(chunks.findIndex((chunk) => chunk.type === "text-delta"))
    }
  )

  // Reproduce: drop the MODEL_CALL_RETRY.retries bound in runModelLoop; the sixth call then
  // answers, and the loop completes.
  test("fails with the last lost connection once its retries are spent", async () => {
    const time = pauses()
    let calls = 0
    const lost = connectionReset()
    const model = new MockLanguageModel({
      stream: async () => {
        calls += 1
        if (calls <= MODEL_CALL_RETRY.retries + 1) throw lost
        return streamFromArray(answer("Too late."))
      },
    })

    const error = await time.outlast(
      runModelLoop({ model, messages: [], signal: new AbortController().signal }).catch(
        (error: unknown) => error
      )
    )

    expect(error).toBe(lost)
    expect(calls).toBe(MODEL_CALL_RETRY.retries + 1)
  })

  // Reproduce: let lostConnectionCode name any error; the binding's own refusal, which it
  // already retried, is then asked again.
  test("does not ask again a call the provider refused", async () => {
    const time = pauses()
    let calls = 0
    const refused = new ModelProviderError("[test] Service unavailable.", "mock", "mock-model", {
      status: 503,
      retryable: true,
    })
    const model = new MockLanguageModel({
      stream: async () => {
        calls += 1
        throw refused
      },
    })

    const error = await time.outlast(
      runModelLoop({ model, messages: [], signal: new AbortController().signal }).catch(
        (error: unknown) => error
      )
    )

    expect(error).toBe(refused)
    expect(calls).toBe(1)
  })

  // Reproduce: drop the readerFailed check in callModel; the reader's own reset is then taken
  // for the provider's, and the call is made again.
  test("does not ask again a call whose reader lost its own connection", async () => {
    const time = pauses()
    let calls = 0
    const lost = connectionReset()
    const model = new MockLanguageModel({
      stream: async () => {
        calls += 1
        return streamFromArray(answer("Done."))
      },
    })

    const error = await time.outlast(
      runModelLoop({
        model,
        messages: [],
        signal: new AbortController().signal,
        onEvent: (chunk) => {
          if (chunk.type === "text-delta") throw lost
        },
      }).catch((error: unknown) => error)
    )

    expect(error).toBe(lost)
    expect(calls).toBe(1)
  })

  // Reproduce: drop the signal check after the pause in runModelLoop; a stopped loop then makes
  // one more call.
  test("stops during its pause when the loop is stopped, without another call", async () => {
    const time = pauses()
    const cancel = new AbortController()
    let calls = 0
    const model = new MockLanguageModel({
      stream: async () => {
        calls += 1
        if (calls === 1) throw connectionReset()
        return streamFromArray(answer("Done."))
      },
    })

    const result = runModelLoop({ model, messages: [], signal: cancel.signal })
    await time.announced(0)
    cancel.abort()

    expect(await result).toEqual({ status: "aborted", steps: [], partialContent: [] })
    expect(calls).toBe(1)
  })
})
