import { describe, expect, spyOn, test } from "bun:test"
import { runModelLoop, toModelMessages } from "@sixb/core/internal/agents"
import type {
  JsonObject,
  LanguageModelRequest,
  LanguageModelStreamEvent,
  ModelOutput,
} from "@sixb/core/models"
import {
  ModelCatalogUnavailableError,
  ModelProviderError,
  UnsupportedModelFeatureError,
} from "@sixb/core/models"
import { MODELS_DEV_URL } from "@sixb/model-protocols/models-dev"
import { agentTraceFromModelSteps } from "../../../packages/agent/src/model-adapters"
import { READ_TOOL_SPEC } from "../../../packages/agent/src/tools/read"
import {
  anthropic,
  type AnthropicOptions,
  createAnthropic as createAnthropicProvider,
} from "../src"
import { anthropicOutputSchema } from "../src/structured-output"

/** A strict tool whose only property is required and bounded: what a viewer of one file takes. */
const VIEW_FILE_TOOL_SPEC = {
  name: "view_file",
  strict: true,
  description: "Inspect a file in the run sandbox.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", minLength: 1 } },
    required: ["path"],
    additionalProperties: false,
  } satisfies JsonObject,
} as const

const modelsDev = {
  anthropic: {
    models: {
      "claude-opus-5": {
        id: "claude-opus-5",
        cost: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
      },
    },
  },
}

// Resolving a model also downloads models.dev prices. Serving them here keeps each test's fetch
// mock, and its request counts, about the Anthropic API.
function createAnthropic(options: AnthropicOptions = {}) {
  const fetch = options.fetch
  if (!fetch) return createAnthropicProvider(options)
  return createAnthropicProvider({
    ...options,
    fetch: async (input, init) =>
      String(input) === MODELS_DEV_URL ? Response.json(modelsDev) : fetch(input, init),
  })
}

function request(overrides: Partial<LanguageModelRequest> = {}): LanguageModelRequest {
  return {
    callId: "call-1",
    messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    tools: [],
    signal: new AbortController().signal,
    ...overrides,
  }
}

function sseResponse(events: readonly unknown[], chunkSize = 17): Response {
  const encoded = new TextEncoder().encode(
    events
      .map(
        (event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`
      )
      .join("")
  )
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < encoded.length; offset += chunkSize) {
          controller.enqueue(encoded.slice(offset, offset + chunkSize))
        }
        controller.close()
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } }
  )
}

async function collect(stream: AsyncIterable<LanguageModelStreamEvent>) {
  const events: LanguageModelStreamEvent[] = []
  for await (const event of stream) events.push(event)
  return events
}

describe("Anthropic provider", () => {
  test("reserves ordinary Anthropic calls without a cache TTL accounting option", async () => {
    // Removal proof: remove estimateReservation from the provider; every estimate disappears.
    const provider = createAnthropic({
      fetch: async () => Response.json({ data: [], has_more: false }),
    })
    for (const request of [undefined, { cache_control: { type: "ephemeral", ttl: "1h" } }]) {
      const model = await provider("claude-opus-5", { request }).resolve?.()
      expect(
        model?.costEstimator?.estimateReservation?.({ inputTokens: 1000, outputTokens: 200 })
      ).toEqual({ currency: "USD", amountNanos: "15000000" })
    }
    const serverToolModel = await provider("claude-opus-5", {
      providerTools: [{ type: "web_search_20260209", name: "web_search" }],
    }).resolve?.()
    expect(
      serverToolModel?.costEstimator?.estimateReservation?.({
        inputTokens: 1000,
        outputTokens: 200,
      })
    ).toBeUndefined()
  })

  test("names its server tools, which Sixb keeps off its own tool names", async () => {
    const provider = createAnthropic({
      fetch: async () => Response.json({ data: [], has_more: false }),
    })

    const model = provider("claude-opus-5", {
      providerTools: [{ type: "web_search_20260209", name: "web_search" }],
    })

    expect(model.providerToolNames).toEqual(["web_search"])
    expect((await model.resolve?.())?.providerToolNames).toEqual(["web_search"])
    expect(provider("claude-opus-5").providerToolNames).toBeUndefined()
  })

  test.each(["$defs", "definitions"])(
    "preserves referenced %s in native output and strict tool schemas",
    async (definitionsKey) => {
      // Regression proof: restore sanitizeSchema's early return for $ref.
      const definition = {
        type: "object",
        properties: { answer: { type: "string", minLength: 1 } },
        required: ["answer"],
        additionalProperties: false,
      }
      const schema = {
        $ref: `#/${definitionsKey}/Answer`,
        [definitionsKey]: { Answer: definition },
      }
      const expectedSchema = {
        $ref: schema.$ref,
        [definitionsKey]: {
          Answer: {
            ...definition,
            properties: { answer: { type: "string", description: "min length: 1." } },
          },
        },
      }
      let body: Record<string, unknown> | undefined
      const provider = createAnthropic({
        fetch: async (_url, init) => {
          body = JSON.parse(String(init?.body))
          return sseResponse([])
        },
      })
      await provider("claude-sonnet-5", { capabilities: { nativeStructuredOutput: true } }).stream(
        request({
          tools: [{ name: "answer", description: "Answer", inputSchema: schema, strict: true }],
          responseFormat: { type: "json", name: "answer", schema },
        })
      )
      expect(body).toMatchObject({
        output_config: { format: { type: "json_schema", schema: expectedSchema } },
        tools: [{ name: "answer", strict: true, input_schema: expectedSchema }],
      })
      expect(definition.properties.answer.minLength).toBe(1)
      expect(
        anthropicOutputSchema({
          $ref: `#/${definitionsKey}/Open`,
          [definitionsKey]: { Open: { type: "object", additionalProperties: true } },
        })
      ).toBeUndefined()
    }
  )

  test.each([
    "claude-fable-5",
    "claude-mythos-5",
    "claude-mythos-preview-20260407",
    "claude-opus-5-5",
  ])("keeps always-on thinking enabled on %s, including summary requests", async (modelId) => {
    // Regression proof: restore unconditional canDisable:true and remove the always-on request guard.
    // Opus 5.5 rejects `disabled` at every effort level and takes no `between_tools` either.
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      const bodies: Record<string, unknown>[] = []
      const provider = createAnthropic({
        fetch: async (url, init) => {
          if (String(url).includes("/models")) {
            return Response.json({
              data: [
                {
                  id: modelId,
                  type: "model",
                  max_tokens: 128_000,
                  capabilities: {
                    thinking: {
                      supported: true,
                      types: { adaptive: { supported: true }, enabled: { supported: false } },
                    },
                    effort: { high: { supported: true } },
                  },
                },
              ],
              has_more: false,
            })
          }
          bodies.push(JSON.parse(String(init?.body)))
          return sseResponse([
            { type: "message_start", message: { id: "msg-summary", usage: {} } },
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "Summary." },
            },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "end_turn" } },
            { type: "message_stop" },
          ])
        },
      })
      const direct = provider(modelId)
      const offline = await direct.resolve!({ offline: true })
      const resolved = await direct.resolve!()
      expect(resolved.definition.capabilities.reasoning).toMatchObject({ canDisable: false })
      for (const model of [direct, offline, resolved]) {
        const result = await runModelLoop({
          model,
          messages: request().messages,
          reasoning: "none",
          maxOutputTokens: 8_192,
          maxSteps: 1,
          signal: request().signal,
        })
        expect(result.status).toBe("completed")
        expect(bodies.at(-1)).toMatchObject({ max_tokens: 8_192 })
        // Thinking stays on; the adapter only asks for its summary.
        expect(bodies.at(-1)?.thinking).toMatchObject({ type: "adaptive", display: "summarized" })
      }
      expect(warn).toHaveBeenCalledTimes(3)
      await resolved.stream(request({ reasoning: "high" }))
      expect(bodies.at(-1)?.output_config).toEqual({ effort: "high" })
      expect(warn).toHaveBeenCalledTimes(3)
    } finally {
      warn.mockRestore()
    }
  })

  test("sanitizes strict tool schemas while preserving local validation constraints", async () => {
    // Regression proof: restore input_schema: tool.inputSchema with unconditional strict: true.
    let body: unknown
    const provider = createAnthropic({
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body))
        return sseResponse([])
      },
    })
    const openSchema = {
      type: "object",
      properties: { metadata: { type: "object", additionalProperties: { type: "string" } } },
      required: ["metadata"],
      additionalProperties: false,
    }
    await provider("claude-sonnet-5").stream(
      request({
        tools: [
          READ_TOOL_SPEC,
          VIEW_FILE_TOOL_SPEC,
          { name: "metadata", description: "Save arbitrary metadata.", inputSchema: openSchema },
        ],
      })
    )
    expect(body).toMatchObject({
      tools: [
        {
          name: "read",
          strict: true,
          input_schema: {
            ...READ_TOOL_SPEC.inputSchema,
            properties: {
              path: READ_TOOL_SPEC.inputSchema.properties.path,
              offset: {
                type: "integer",
                description: "One-based start line. Default: 1.\nminimum: 1.",
              },
              limit: {
                type: "integer",
                description: "Requested line count. Default and maximum: 2,000.\nminimum: 1.",
              },
            },
          },
        },
        {
          name: "view_file",
          strict: true,
          input_schema: {
            ...VIEW_FILE_TOOL_SPEC.inputSchema,
            properties: { path: { type: "string", description: "min length: 1." } },
          },
        },
        { name: "metadata", input_schema: openSchema },
      ],
    })
    expect((body as { tools: object[] }).tools[2]).not.toHaveProperty("strict")
    const encoded = JSON.stringify(body)
    expect(encoded).not.toContain('"minimum"')
    expect(encoded).not.toContain('"minLength"')
    expect(READ_TOOL_SPEC.inputSchema.properties.offset.minimum).toBe(1)
    expect(VIEW_FILE_TOOL_SPEC.inputSchema.properties.path.minLength).toBe(1)
  })

  test("sends strict only the tools that ask, in order, within Anthropic's limits", async () => {
    // Regression proof: send every tool whose schema sanitizes as strict, or drop the
    // messagesStrictTools budget; the request then asks for 21 strict tools and is refused.
    let body: { tools: { name: string; strict?: boolean }[] } | undefined
    const provider = createAnthropic({
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body))
        return sseResponse([])
      },
    })
    const closed = (properties: JsonObject, required: string[]): JsonObject => ({
      type: "object",
      properties,
      required,
      additionalProperties: false,
    })
    const one = closed({ q: { type: "string" } }, ["q"])
    const tools = [
      { name: "unasked", description: "No strict.", inputSchema: one },
      {
        name: "wide",
        description: "25 optional properties.",
        inputSchema: closed(
          Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`p${index}`, {}])),
          []
        ),
        strict: true,
      },
      ...Array.from({ length: 21 }, (_, index) => ({
        name: `budget_${index}`,
        description: "Strict.",
        inputSchema: one,
        strict: true,
      })),
    ]

    await provider("claude-sonnet-5", { capabilities: { nativeStructuredOutput: true } }).stream(
      request({ tools })
    )

    const strict = body?.tools.filter((tool) => tool.strict).map((tool) => tool.name)
    expect(strict).toEqual(Array.from({ length: 20 }, (_, index) => `budget_${index}`))
    expect(body?.tools.find((tool) => tool.name === "unasked")).not.toHaveProperty("strict")
  })

  test("sends tools unconstrained once Anthropic refuses them, and at once after that", async () => {
    // Regression proof: drop the isStrictToolLimitError retry in stream(), or the
    // strictToolRefusals check in requestTools.
    const bodies: { tools: { strict?: boolean }[] }[] = []
    const provider = createAnthropic({
      maxRetries: 0,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        bodies.push(body)
        if (body.tools.some((tool: { strict?: boolean }) => tool.strict)) {
          return Response.json(
            {
              type: "error",
              error: {
                type: "invalid_request_error",
                message: "The compiled grammar is too large, which would cause performance issues.",
              },
            },
            { status: 400 }
          )
        }
        return sseResponse([])
      },
    })
    const model = provider("claude-sonnet-5", { capabilities: { nativeStructuredOutput: true } })
    const tools = [
      {
        name: "refused_grammar",
        description: "Strict.",
        inputSchema: {
          type: "object",
          properties: { q: { type: "string" } },
          required: ["q"],
          additionalProperties: false,
        },
        strict: true,
      },
    ]

    await model.stream(request({ tools }))
    await model.stream(request({ tools }))

    expect(bodies.map((body) => body.tools.some((tool) => tool.strict))).toEqual([
      true,
      false,
      false,
    ])
  })

  test.each([false, true])(
    "replays durable Anthropic tool outcomes (error: %s)",
    async (failTool) => {
      // Regression proof: copy the call's providerMetadata onto toolResultModelPart again.
      const bodies: Record<string, unknown>[] = []
      const provider = createAnthropic({
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)))
          const toolCall = bodies.length === 1
          return sseResponse([
            { type: "message_start", message: { id: `msg-${bodies.length}`, usage: {} } },
            {
              type: "content_block_start",
              index: 0,
              content_block: toolCall
                ? { type: "tool_use", id: "toolu-1", name: "lookup", input: {} }
                : { type: "text", text: "Done." },
            },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: toolCall ? "tool_use" : "end_turn" } },
            { type: "message_stop" },
          ])
        },
      })
      const model = provider("claude-sonnet-5")
      const initial = request()
      const first = await runModelLoop({
        model,
        messages: initial.messages,
        signal: initial.signal,
        maxSteps: 2,
        tools: [
          {
            name: "lookup",
            description: "Look up a value.",
            inputSchema: { type: "object", properties: {}, additionalProperties: false },
            parseInput: (value) => value,
            execute: async () => {
              if (failTool) throw new Error("lookup failed")
              return "sunny"
            },
            errorText: () => "lookup failed",
          },
        ],
      })
      const parts = agentTraceFromModelSteps(first.steps)
      const replay = toModelMessages([{ role: "assistant", parts }])
      const second = await runModelLoop({
        model,
        messages: [
          ...initial.messages,
          ...replay,
          { role: "user", content: [{ type: "text", text: "Continue." }] },
        ],
        signal: initial.signal,
        maxSteps: 1,
      })
      expect(second.status).toBe("completed")
      expect(bodies[2]?.messages).toEqual([
        ...initial.messages,
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu-1", name: "lookup", input: {} }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu-1",
              content: failTool ? "lookup failed" : "sunny",
              ...(failTool ? { is_error: true } : {}),
            },
          ],
        },
        { role: "assistant", content: [{ type: "text", text: "Done." }] },
        { role: "user", content: [{ type: "text", text: "Continue." }] },
      ])
    }
  )

  test.each(["claude-sonnet-4-6", "claude-opus-4-7", "claude-opus-4-6-20260205"])(
    "activates adaptive thinking for named effort on %s",
    async (modelId) => {
      // Regression proof: return only { effort: reasoning } in anthropicReasoningRequest.
      const bodies: Record<string, unknown>[] = []
      const provider = createAnthropic({
        models: [
          {
            kind: "language",
            providerId: "anthropic",
            modelId,
            capabilities: { reasoning: { canDisable: true, efforts: ["low", "medium", "high"] } },
          },
        ],
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)))
          return sseResponse([])
        },
      })
      const model = await provider(modelId).resolve!({ offline: true })
      for (const reasoning of ["low", "medium", "high", "none", "provider-default"] as const) {
        await model.stream(request({ reasoning }))
      }
      await model.stream(request())
      // Claude 4.7 hides thinking text unless asked; 4.6 summarizes by default.
      const adaptive =
        modelId === "claude-opus-4-7"
          ? { type: "adaptive", display: "summarized" }
          : { type: "adaptive" }
      expect(
        bodies.map((body) => ({ thinking: body.thinking, output_config: body.output_config }))
      ).toEqual([
        { thinking: adaptive, output_config: { effort: "low" } },
        { thinking: adaptive, output_config: { effort: "medium" } },
        { thinking: adaptive, output_config: { effort: "high" } },
        { thinking: { type: "disabled" }, output_config: undefined },
        { thinking: undefined, output_config: undefined },
        { thinking: undefined, output_config: undefined },
      ])
    }
  )

  /** Claude 5.5 and later: see messagesPreservedThinking. */
  const dropsStale = {
    type: "adaptive",
    block_binding: { prefix_mismatch_behavior: "drop_block" },
  } as const

  test.each([
    ["claude-opus-5-5", undefined, { ...dropsStale, display: "summarized" }],
    ["claude-sonnet-5-5", "high", { ...dropsStale, display: "summarized" }],
    ["claude-haiku-5-5", "provider-default", { ...dropsStale, display: "summarized" }],
    ["claude-opus-5", "none", { type: "disabled" }],
    ["claude-opus-4-8", undefined, undefined],
    ["claude-sonnet-4-6", "high", { type: "adaptive" }],
  ] as const)(
    "asks %s for summarized thinking wherever it would hide it (reasoning %s)",
    async (modelId, reasoning, thinking) => {
      // Regression proof: send reasoning.thinking unchanged; Claude 5 thinking text comes back empty.
      const bodies: Record<string, unknown>[] = []
      const provider = createAnthropic({
        models: [
          {
            kind: "language",
            providerId: "anthropic",
            modelId,
            capabilities: { reasoning: { canDisable: true, efforts: ["low", "medium", "high"] } },
          },
        ],
        fetch: async (_url, init) => {
          bodies.push(JSON.parse(String(init?.body)))
          return sseResponse([])
        },
      })
      const model = await provider(modelId).resolve!({ offline: true })
      await model.stream(request({ reasoning }))
      expect(bodies[0]?.thinking).toEqual(thinking)
    }
  )

  test.each([
    ["claude-sonnet-5-5", { type: "between_tools" }],
    ["claude-sonnet-5-5-20261101", { type: "between_tools" }],
    ["claude-sonnet-5", { type: "disabled" }],
    ["claude-opus-5", { type: "disabled" }],
    ["claude-haiku-5-5", { type: "disabled" }],
    ["claude-opus-4-8", { type: "disabled" }],
  ] as const)("turns thinking off on %s the way the model accepts", async (modelId, thinking) => {
    // Regression proof: send { type: "disabled" } for every model; Sonnet 5.5 answers that with a
    // 400 that asks for between_tools, and between_tools 400s on every other model.
    const bodies: Record<string, unknown>[] = []
    const provider = createAnthropic({
      models: [
        {
          kind: "language",
          providerId: "anthropic",
          modelId,
          capabilities: { reasoning: { canDisable: true, efforts: ["low", "medium", "high"] } },
        },
      ],
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return sseResponse([])
      },
    })
    const model = await provider(modelId).resolve!({ offline: true })
    await model.stream(request({ reasoning: "none" }))
    // between_tools takes no other field and only effort high or below, so neither is sent.
    expect(bodies[0]?.thinking).toEqual(thinking)
    expect(bodies[0]?.output_config).toBeUndefined()
  })

  test("turns thinking off the way the catalog lists, for models it names first", async () => {
    // Regression proof: ignore the catalog's thinking types in anthropicThinkingOff. Neither model
    // is one the fallback knows, so it would send `disabled` to both.
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const thinking = (types: Record<string, boolean>) => ({
      supported: true,
      types: Object.fromEntries(
        Object.entries(types).map(([type, supported]) => [type, { supported }])
      ),
    })
    const bodies: Record<string, unknown>[] = []
    const provider = createAnthropic({
      fetch: async (url, init) => {
        if (String(url).includes("/models")) {
          return Response.json({
            data: [
              {
                id: "claude-sonnet-6",
                type: "model",
                capabilities: {
                  thinking: thinking({ adaptive: true, disabled: false, between_tools: true }),
                },
              },
              {
                id: "claude-opus-6",
                type: "model",
                capabilities: {
                  thinking: thinking({ adaptive: true, disabled: false, between_tools: false }),
                },
              },
            ],
            has_more: false,
          })
        }
        bodies.push(JSON.parse(String(init?.body)))
        return sseResponse([])
      },
    })
    try {
      const sonnet = await provider("claude-sonnet-6").resolve!()
      const opus = await provider("claude-opus-6").resolve!()
      expect(sonnet.definition.capabilities.reasoning).toMatchObject({ canDisable: true })
      expect(opus.definition.capabilities.reasoning).toMatchObject({ canDisable: false })

      // A direct binding reads the catalog once it has loaded.
      for (const model of [sonnet, provider("claude-sonnet-6"), opus]) {
        await model.stream(request({ reasoning: "none" }))
      }
      expect(bodies.map((body) => body.thinking)).toEqual([
        { type: "between_tools" },
        { type: "between_tools" },
        { ...dropsStale, display: "summarized" },
      ])
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      warn.mockRestore()
    }
  })

  test("selects the workspace for keys that can act on several", async () => {
    const headers: Headers[] = []
    const fetch = async (_url: string | URL | Request, init?: RequestInit) => {
      headers.push(new Headers(init?.headers))
      return sseResponse([])
    }
    const previous = process.env.ANTHROPIC_WORKSPACE_ID
    process.env.ANTHROPIC_WORKSPACE_ID = "wrkspc_env"
    try {
      await createAnthropic({ fetch })("claude-opus-5-5").stream(request())
      await createAnthropic({ fetch, workspaceId: "wrkspc_option" })("claude-opus-5-5").stream(
        request()
      )
      delete process.env.ANTHROPIC_WORKSPACE_ID
      await createAnthropic({ fetch })("claude-opus-5-5").stream(request())
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_WORKSPACE_ID
      else process.env.ANTHROPIC_WORKSPACE_ID = previous
    }

    expect(headers.map((header) => header.get("anthropic-workspace-id"))).toEqual([
      "wrkspc_env",
      "wrkspc_option",
      null,
    ])
  })

  test("uses configured credentials, metadata, and snapshotted request options", async () => {
    // Removal proof: omit configuredModels or the model-options snapshot.
    const options = { maxOutputTokens: 512, request: { temperature: 0.2 } }
    const bodies: Record<string, unknown>[] = []
    const provider = createAnthropic({
      apiKey: "configured-key",
      models: [
        {
          kind: "language",
          providerId: "anthropic",
          modelId: "claude-sonnet-4-5",
          contextWindow: 64_000,
          maxOutputTokens: 1_024,
          capabilities: { nativeStructuredOutput: true },
        },
      ],
      fetch: async (url, init) => {
        expect(String(url)).toEndWith("/messages")
        expect(new Headers(init?.headers).get("x-api-key")).toBe("configured-key")
        bodies.push(JSON.parse(String(init?.body)))
        return sseResponse([])
      },
    })
    const model = provider("claude-sonnet-4-5", options)
    options.request.temperature = 0.9
    expect(model.definition.contextWindow).toBe(64_000)
    expect(await provider.catalog.get(model.modelId)).toMatchObject({ contextWindow: 64_000 })
    const resolved = await model.resolve!({ offline: true })
    await resolved.stream(request({ maxOutputTokens: 900 }))
    expect(bodies[0]).toMatchObject({ max_tokens: 512, temperature: 0.2 })
  })
  test("resolves model input limits through the shared catalog without mutating the binding", async () => {
    // Regression proof: skip catalog resolution or expire loadPromise before loadedAt is set.
    let calls = 0
    const provider = createAnthropic({
      apiKey: "test",
      fetch: async (_url, init) => {
        calls += 1
        expect(init?.signal).toBeInstanceOf(AbortSignal)
        return Response.json({
          data: [
            {
              id: "claude-sonnet-4-5",
              type: "model",
              max_input_tokens: 200_000,
              max_tokens: 64_000,
              capabilities: {},
            },
          ],
          has_more: false,
        })
      },
    })
    const model = provider("claude-sonnet-4-5", { capabilities: { localTools: false } })
    const original = model.definition
    expect(calls).toBe(0)
    const [resolved, other] = await Promise.all([
      model.resolve?.(),
      provider("claude-sonnet-4-5").resolve?.(),
    ])
    expect(calls).toBe(1)
    expect(resolved?.definition).toMatchObject({
      maxInputTokens: 200_000,
      capabilities: { localTools: false },
    })
    expect(resolved?.definition.contextWindow).toBeUndefined()
    expect(other?.definition.maxInputTokens).toBe(200_000)
    expect(model.definition).toBe(original)
    expect(model.definition.maxInputTokens).toBeUndefined()
    await model.resolve?.()
    expect(calls).toBe(1)
  })

  test("resolves supplied definitions offline and preserves binding pricing modifiers", async () => {
    const provider = createAnthropic({
      models: [
        {
          kind: "language",
          providerId: "anthropic",
          modelId: "claude-sonnet-4-5",
          maxInputTokens: 123_000,
          capabilities: {},
        },
      ],
      fetch: async () => {
        throw new Error("must not fetch")
      },
    })
    const model = provider("claude-sonnet-4-5", {
      providerTools: [{ type: "web_search_20250305", name: "web_search" }],
    })
    const definition = (await model.resolve?.())?.definition
    expect(definition?.maxInputTokens).toBe(123_000)
    expect(definition).not.toHaveProperty("rateCard")
    expect(model.costEstimator?.estimate({ usage: {} }).status).toBe("unpriceable")
  })

  test("reports catalog failures, retries later, and does not invent unknown model limits", async () => {
    let calls = 0
    const provider = createAnthropic({
      apiKey: "test",
      fetch: async () => {
        if (++calls === 1) throw new Error("catalog unavailable")
        return Response.json({ data: [], has_more: false })
      },
    })
    const model = provider("custom-model", { maxOutputTokens: 512 })
    await expect(model.resolve?.()).rejects.toThrow("catalog unavailable")
    expect((await model.resolve?.())?.definition).toEqual(model.definition)
    expect(model.definition.maxInputTokens).toBeUndefined()
    expect(calls).toBe(2)
  })
  test("honors per-call summary limits without raising the model ceiling", async () => {
    // Regression proof: use this.maxOutputTokens unconditionally in prepareRequest.
    const bodies: Record<string, unknown>[] = []
    const provider = createAnthropic({
      apiKey: "test",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return sseResponse([])
      },
    })
    const model = provider("claude-sonnet-4-5", { maxOutputTokens: 2_048 })
    await model.stream(request({ maxOutputTokens: 512, reasoning: "none" }))
    await model.stream(request({ maxOutputTokens: 4_096 }))
    expect(bodies.map((body) => body.max_tokens)).toEqual([512, 2_048])
    await expect(model.stream(request({ maxOutputTokens: 0 }))).rejects.toThrow(
      "positive safe integer"
    )
    expect(bodies).toHaveLength(2)
  })

  test("drops thinking a changed prompt made stale, beside the project's own betas", async () => {
    // Regression proof: return `body` and `betas: []` from messagesPreservedThinking in
    // prepareRequest; the project's betas are then sent alone and Claude 5.6 answers the turn
    // with a 400. Set the header from `betas` without the project's: theirs are lost.
    const sent: { headers: Headers; body: Record<string, unknown> }[] = []
    const provider = createAnthropic({
      apiKey: "test",
      betas: ["one-beta"],
      headers: { "Anthropic-Beta": "header-beta, one-beta" },
      fetch: async (_url, init) => {
        sent.push({
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body)),
        })
        return sseResponse([])
      },
    })
    await provider("claude-sonnet-5-6").stream(request())
    await provider("claude-opus-5").stream(request())

    expect(sent.map(({ headers }) => headers.get("anthropic-beta"))).toEqual([
      "header-beta,one-beta,thinking-binding-controls-2026-08-01",
      "header-beta,one-beta",
    ])
    expect(sent.map(({ body }) => body.thinking)).toEqual([
      { ...dropsStale, display: "summarized" },
      { type: "adaptive", display: "summarized" },
    ])
  })

  // Removal proof: return the `Headers` from anthropicHeaders; it spreads to nothing, and the
  // request goes out without its key.
  test("gives a project's fetch headers it can spread", async () => {
    let sent: Record<string, unknown> = {}
    const provider = createAnthropic({
      apiKey: "test",
      fetch: async (_url, init) => {
        sent = { ...init?.headers, "x-trace": "1" }
        return sseResponse([])
      },
    })
    await provider("claude-opus-5").stream(request())

    expect(sent).toMatchObject({
      "x-api-key": "test",
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
      "x-trace": "1",
    })
  })

  test("maps Messages API requests and normalizes text, thinking, and usage", async () => {
    let capturedUrl = ""
    let capturedHeaders: Headers | undefined
    let capturedBody: Record<string, unknown> | undefined
    const provider = createAnthropic({
      baseUrl: "https://anthropic.example/v1/",
      apiKey: () => "secret-key",
      apiVersion: "2023-06-01",
      betas: ["one-beta", "two-beta"],
      headers: { "x-project": "sixb" },
      fetch: async (input, init) => {
        capturedUrl = String(input)
        capturedHeaders = new Headers(init?.headers)
        capturedBody = JSON.parse(String(init?.body))
        return sseResponse([
          {
            type: "message_start",
            message: {
              id: "msg-1",
              model: "claude-opus-5-20260724",
              usage: {
                input_tokens: 12,
                cache_creation_input_tokens: 4,
                cache_read_input_tokens: 3,
                output_tokens: 1,
              },
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "", signature: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Think" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "signature_delta", signature: "signed" },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "content_block_start",
            index: 1,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 1,
            delta: { type: "text_delta", text: "Hello" },
          },
          { type: "content_block_stop", index: 1 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: {
              output_tokens: 7,
              output_tokens_details: { thinking_tokens: 2 },
            },
          },
          { type: "message_stop" },
        ])
      },
    })
    const model = provider("claude-opus-5", {
      maxOutputTokens: 8_192,
      request: { temperature: 0.2, cache_control: { type: "ephemeral" } },
      providerTools: [{ type: "web_search_20260209", name: "web_search" }],
      capabilities: { nativeStructuredOutput: true },
    })
    const result = await model.stream(
      request({
        reasoning: "medium",
        messages: [
          { role: "system", content: "Be useful." },
          {
            role: "user",
            content: [
              { type: "text", text: "Read this." },
              {
                type: "file",
                data: new URL("data:image/png;base64,aGVsbG8="),
                mediaType: "image/png",
              },
            ],
          },
        ],
        tools: [
          {
            name: "echo",
            description: "Echo input.",
            inputSchema: { type: "object", properties: { value: { type: "string" } } },
          },
        ],
        responseFormat: {
          type: "json",
          name: "answer",
          schema: {
            type: "object",
            properties: { answer: { type: "string" } },
            required: ["answer"],
            additionalProperties: false,
          },
        },
      })
    )
    const events = await collect(result.events)

    expect(capturedUrl).toBe("https://anthropic.example/v1/messages")
    expect(capturedHeaders?.get("x-api-key")).toBe("secret-key")
    expect(capturedHeaders?.get("anthropic-version")).toBe("2023-06-01")
    expect(capturedHeaders?.get("anthropic-beta")).toBe("one-beta,two-beta")
    expect(capturedHeaders?.get("x-project")).toBe("sixb")
    expect(capturedBody).toMatchObject({
      model: "claude-opus-5",
      max_tokens: 8192,
      stream: true,
      temperature: 0.2,
      cache_control: { type: "ephemeral" },
      system: [{ type: "text", text: "Be useful." }],
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Read this." },
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
            },
          ],
        },
      ],
      tools: [
        { type: "web_search_20260209", name: "web_search" },
        {
          name: "echo",
          input_schema: { type: "object", properties: { value: { type: "string" } } },
        },
      ],
      tool_choice: { type: "auto" },
      output_config: {
        effort: "medium",
        format: {
          type: "json_schema",
          schema: { type: "object", properties: { answer: { type: "string" } } },
        },
      },
    })
    expect(events).toEqual([
      { type: "stream-start" },
      {
        type: "response-metadata",
        id: "msg-1",
        modelId: "claude-opus-5-20260724",
        providerIds: { responseId: "msg-1" },
        inputUsage: {
          inputTokens: 19,
          uncachedInputTokens: 12,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 4,
          raw: { input_tokens: 12, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 },
        },
      },
      { type: "reasoning-start", id: "content:0" },
      { type: "reasoning-delta", id: "content:0", delta: "Think" },
      {
        type: "reasoning-end",
        id: "content:0",
        providerData: {
          anthropic: {
            block: { type: "thinking", thinking: "Think", signature: "signed" },
          },
        },
      },
      { type: "text-start", id: "content:1" },
      { type: "text-delta", id: "content:1", delta: "Hello" },
      {
        type: "text-end",
        id: "content:1",
        providerData: { anthropic: { block: { type: "text", text: "Hello" } } },
      },
      {
        type: "finish",
        finishReason: "stop",
        rawFinishReason: "end_turn",
        usage: {
          inputTokens: 19,
          outputTokens: 7,
          uncachedInputTokens: 12,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 4,
          textOutputTokens: 5,
          reasoningOutputTokens: 2,
          raw: {
            input_tokens: 12,
            cache_creation_input_tokens: 4,
            cache_read_input_tokens: 3,
            output_tokens: 7,
            output_tokens_details: { thinking_tokens: 2 },
          },
        },
      },
    ])
  })

  test("resolves native structured output through the callable provider path", async () => {
    const requested: string[] = []
    let messageBody: Record<string, unknown> | undefined
    const provider = createAnthropic({
      baseUrl: "https://anthropic.example/v1",
      apiKey: "secret-key",
      fetch: async (input, init) => {
        const url = String(input)
        requested.push(url)
        if (url.includes("/models")) {
          return Response.json({
            data: [
              {
                id: "claude-sonnet-5",
                type: "model",
                max_tokens: 128_000,
                capabilities: { structured_outputs: { supported: true } },
              },
            ],
            has_more: false,
          })
        }
        messageBody = JSON.parse(String(init?.body))
        return sseResponse([
          {
            type: "message_start",
            message: {
              id: "msg-structured-native",
              model: "claude-sonnet-5",
              usage: { input_tokens: 8, output_tokens: 1 },
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: '{"answer":"yes"}' },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 5 },
          },
          { type: "message_stop" },
        ])
      },
    })

    const result = await runModelLoop({
      model: provider("claude-sonnet-5"),
      messages: [{ role: "user", content: [{ type: "text", text: "Answer yes." }] }],
      output: answerOutput(),
      maxSteps: 1,
      signal: new AbortController().signal,
    })

    expect(result).toMatchObject({ status: "completed", output: { answer: "yes" } })
    expect(requested).toEqual([
      "https://anthropic.example/v1/models?limit=1000",
      "https://anthropic.example/v1/messages",
    ])
    expect(messageBody).toMatchObject({
      output_config: {
        format: {
          type: "json_schema",
          schema: {
            type: "object",
            properties: {
              answer: { type: "string", description: "pattern: ^yes$." },
            },
            required: ["answer"],
            additionalProperties: false,
          },
        },
      },
    })
    expect(messageBody?.tools).toBeUndefined()
  })

  // Regression proof: restore the JSON-tool fallback in prepareRequest.
  test.each([false, true])(
    "rejects unsupported structured output before inference (native: %s)",
    async (nativeStructuredOutput) => {
      let requests = 0
      const model = createAnthropic({
        fetch: async () => {
          requests += 1
          return sseResponse([])
        },
      })("claude-sonnet-4-6", { capabilities: { nativeStructuredOutput } })
      await expect(
        model.stream(
          request({
            responseFormat: {
              type: "json",
              name: "answer",
              schema: nativeStructuredOutput
                ? { ...answerOutput().schema, additionalProperties: true }
                : answerOutput().schema,
            },
          })
        )
      ).rejects.toBeInstanceOf(UnsupportedModelFeatureError)
      expect(requests).toBe(0)
    }
  )

  test("preserves manual thinking with native structured output", async () => {
    let body: unknown
    const provider = createAnthropic({
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body))
        return sseResponse([])
      },
    })
    await provider("claude-sonnet-4-6", {
      capabilities: {
        nativeStructuredOutput: true,
        reasoning: { budgetTokens: { min: 1024 } },
      },
    }).stream(
      request({
        reasoning: { budgetTokens: 4096 },
        responseFormat: { type: "json", name: "answer", schema: answerOutput().schema },
      })
    )
    expect(body).toMatchObject({
      thinking: { type: "enabled", budget_tokens: 4096 },
      output_config: { format: { type: "json_schema" } },
    })
    expect(body).not.toHaveProperty("tool_choice")
  })

  test("uses provider-owned model output limits when no request ceiling is configured", async () => {
    const bodies: Record<string, unknown>[] = []
    const transport = {
      fetch: async (_input: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        return sseResponse([])
      },
    }
    const provider = createAnthropic(transport)
    const expected = [
      ["claude-sonnet-5", 128_000],
      ["claude-sonnet-4-6", 128_000],
      ["claude-haiku-4-5-20251001", 64_000],
      ["claude-opus-4-1-20250805", 32_000],
      ["claude-3-haiku-20240307", 4_096],
      ["claude-future-6", 128_000],
    ] as const

    for (const [modelId, maxOutputTokens] of expected) {
      const model = provider(modelId)
      expect(model.definition.maxOutputTokens).toBe(maxOutputTokens)
      await model.stream(request())
    }
    expect(bodies.map((body) => body.max_tokens)).toEqual(expected.map((entry) => entry[1]))

    expect(() => provider("custom-compatible-model")).toThrow(
      "maxOutputTokens is required for unknown model 'custom-compatible-model'"
    )
    const explicit = provider("custom-compatible-model", { maxOutputTokens: 12_000 })
    expect(explicit.definition.maxOutputTokens).toBeUndefined()
    await explicit.stream(request())
    expect(bodies.at(-1)?.max_tokens).toBe(12_000)

    const configured = createAnthropic({
      ...transport,
      models: [
        {
          kind: "language",
          providerId: "anthropic",
          modelId: "custom-compatible-model",
          maxOutputTokens: 24_000,
          capabilities: {},
        },
      ],
    })("custom-compatible-model")
    expect(configured.definition.maxOutputTokens).toBe(24_000)
    await configured.stream(request())
    expect(bodies.at(-1)?.max_tokens).toBe(24_000)
  })

  // Regression proof: restore the minimal-effort throw in anthropicReasoningRequest.
  test("maps exact reasoning budgets and warns before falling back for unsupported effort", async () => {
    let capturedBody: Record<string, unknown> | undefined
    let requests = 0
    const provider = createAnthropic({
      apiKey: "secret-key",
      fetch: async (_input, init) => {
        requests += 1
        capturedBody = JSON.parse(String(init?.body))
        return sseResponse([])
      },
    })
    await provider("claude-sonnet-4", { maxOutputTokens: 8_192 }).stream(
      request({ reasoning: { budgetTokens: 4_096 } })
    )

    expect(capturedBody).toMatchObject({
      thinking: { type: "enabled", budget_tokens: 4_096 },
    })
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    try {
      await provider("claude-sonnet-4").stream(request({ reasoning: "minimal" }))
      expect(requests).toBe(2)
      expect(capturedBody?.thinking).toBeUndefined()
      expect(capturedBody?.output_config).toBeUndefined()
      expect(warn).toHaveBeenCalledWith(
        "[SixbAnthropic] Model 'claude-sonnet-4' does not support reasoning effort 'minimal'. Using provider-default reasoning instead."
      )
    } finally {
      warn.mockRestore()
    }
  })

  test("streams tool JSON and replays signed provider blocks exactly", async () => {
    let capturedBody: Record<string, unknown> | undefined
    let call = 0
    const provider = createAnthropic({
      baseUrl: "https://anthropic.example/v1",
      fetch: async (_input, init) => {
        call += 1
        capturedBody = JSON.parse(String(init?.body))
        return call === 1
          ? sseResponse([
              {
                type: "message_start",
                message: { id: "msg-tool", model: "claude-sonnet-5", usage: {} },
              },
              {
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "toolu-1", name: "weather", input: {} },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: '{"city":' },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: '"Boston"}' },
              },
              { type: "content_block_stop", index: 0 },
              {
                type: "content_block_start",
                index: 1,
                content_block: { type: "redacted_thinking", data: "opaque" },
              },
              { type: "content_block_stop", index: 1 },
              {
                type: "content_block_start",
                index: 2,
                content_block: {
                  type: "server_tool_use",
                  id: "srvtoolu-1",
                  name: "web_search",
                  input: {},
                },
              },
              {
                type: "content_block_delta",
                index: 2,
                delta: { type: "input_json_delta", partial_json: '{"query":"weather"}' },
              },
              { type: "content_block_stop", index: 2 },
              {
                type: "content_block_start",
                index: 3,
                content_block: {
                  type: "web_search_tool_result",
                  tool_use_id: "srvtoolu-1",
                  content: [{ type: "web_search_result", title: "Forecast" }],
                },
              },
              { type: "content_block_stop", index: 3 },
              {
                type: "message_delta",
                delta: { stop_reason: "tool_use" },
                usage: { output_tokens: 20 },
              },
              { type: "message_stop" },
            ])
          : sseResponse([
              {
                type: "message_start",
                message: { id: "msg-next", model: "claude-sonnet-5", usage: {} },
              },
              {
                type: "message_delta",
                delta: { stop_reason: "end_turn" },
                usage: { output_tokens: 1 },
              },
              { type: "message_stop" },
            ])
      },
    })
    const model = provider("claude-sonnet-5")
    const first = await model.stream(request())
    const events = await collect(first.events)

    expect(events).toContainEqual({
      type: "tool-input-end",
      id: "toolu-1",
      providerData: {
        anthropic: {
          block: {
            type: "tool_use",
            id: "toolu-1",
            name: "weather",
            input: { city: "Boston" },
          },
        },
      },
    })
    expect(events).toContainEqual({
      type: "provider-state",
      providerId: "anthropic",
      data: { block: { type: "redacted_thinking", data: "opaque" } },
    })
    expect(events).toContainEqual({
      type: "provider-state",
      providerId: "anthropic",
      data: {
        block: {
          type: "server_tool_use",
          id: "srvtoolu-1",
          name: "web_search",
          input: { query: "weather" },
        },
      },
    })

    const second = await model.stream(
      request({
        messages: [
          {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                toolCallId: "toolu-1",
                toolName: "weather",
                input: { city: "Boston" },
                providerData: {
                  anthropic: {
                    block: {
                      type: "tool_use",
                      id: "toolu-1",
                      name: "weather",
                      input: { city: "Boston" },
                    },
                  },
                },
              },
              {
                type: "provider-state",
                providerId: "anthropic",
                data: { block: { type: "redacted_thinking", data: "opaque" } },
              },
              {
                type: "provider-state",
                providerId: "anthropic",
                data: {
                  block: {
                    type: "server_tool_use",
                    id: "srvtoolu-1",
                    name: "web_search",
                    input: { query: "weather" },
                  },
                },
              },
              {
                type: "provider-state",
                providerId: "anthropic",
                data: {
                  block: {
                    type: "web_search_tool_result",
                    tool_use_id: "srvtoolu-1",
                    content: [{ type: "web_search_result", title: "Forecast" }],
                  },
                },
              },
            ],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId: "toolu-1",
                toolName: "weather",
                output: { type: "json", value: { temperature: 70 } },
              },
            ],
          },
        ],
      })
    )
    await collect(second.events)

    expect(capturedBody?.messages).toEqual([
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "toolu-1", name: "weather", input: { city: "Boston" } },
          { type: "redacted_thinking", data: "opaque" },
          {
            type: "server_tool_use",
            id: "srvtoolu-1",
            name: "web_search",
            input: { query: "weather" },
          },
          {
            type: "web_search_tool_result",
            tool_use_id: "srvtoolu-1",
            content: [{ type: "web_search_result", title: "Forecast" }],
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu-1",
            content: '{"temperature":70}',
          },
        ],
      },
    ])
  })

  test("loads paged model metadata, capabilities, and explicit rate cards", async () => {
    const requested: string[] = []
    const provider = createAnthropic({
      apiKey: "catalog-key",
      fetch: async (input, init) => {
        const url = String(input)
        requested.push(url)
        expect(new Headers(init?.headers).get("x-api-key")).toBe("catalog-key")
        if (!url.includes("after_id=")) {
          return Response.json({
            data: [
              {
                id: "claude-opus-5",
                type: "model",
                display_name: "Claude Opus 5",
                created_at: "2026-07-24T00:00:00Z",
                max_input_tokens: 1_000_000,
                max_tokens: 128_000,
                capabilities: {
                  image_input: { supported: true },
                  pdf_input: { supported: true },
                  thinking: {
                    supported: true,
                    types: {
                      adaptive: { supported: true },
                      enabled: { supported: false },
                    },
                  },
                  effort: {
                    low: { supported: true },
                    medium: { supported: true },
                    high: { supported: true },
                    xhigh: { supported: true },
                    max: { supported: true },
                  },
                  structured_outputs: { supported: true },
                  code_execution: { supported: true },
                },
              },
            ],
            has_more: true,
            last_id: "claude-opus-5",
          })
        }
        return Response.json({
          data: [
            {
              id: "claude-sonnet-5",
              type: "model",
              display_name: "Claude Sonnet 5",
              created_at: "2026-07-24T00:00:00Z",
              capabilities: {},
            },
          ],
          has_more: false,
          last_id: "claude-sonnet-5",
        })
      },
    })

    const definitions = await provider.catalog.list()
    expect(requested).toHaveLength(2)
    expect(requested[1]).toContain("after_id=claude-opus-5")
    expect(definitions[0]).toMatchObject({
      modelId: "claude-opus-5",
      name: "Claude Opus 5",
      releaseDate: "2026-07-24",
      maxInputTokens: 1_000_000,
      maxOutputTokens: 128_000,
      capabilities: {
        inputMediaTypes: ["image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"],
        reasoning: {
          canDisable: true,
          efforts: ["low", "medium", "high", "xhigh", "max"],
        },
        localTools: true,
        parallelToolCalls: true,
        nativeStructuredOutput: true,
        providerExecutedTools: true,
      },
    })
    expect(definitions[1]?.capabilities.reasoning).toBe(false)
    expect(definitions[0]).not.toHaveProperty("rateCard")
    const resolved = await provider("claude-opus-5").resolve?.()
    expect(
      resolved?.costEstimator?.estimate({
        usage: {
          inputTokens: 100,
          uncachedInputTokens: 100,
          outputTokens: 10,
          cacheReadInputTokens: 0,
          cacheWrite5mInputTokens: 0,
          cacheWrite1hInputTokens: 0,
        },
      })
    ).toMatchObject({ status: "rated", money: { amountNanos: "750000" } })
  })

  test("prices request options from models.dev once resolved", async () => {
    // Regression proof: ignore speed or inference_geo in anthropicRateCard.
    const provider = createAnthropic({
      fetch: async () => Response.json({ data: [], has_more: false }),
    })
    const binding = provider("claude-opus-5", {
      request: {
        speed: "fast",
        inference_geo: "us",
        cache_control: { type: "ephemeral", ttl: "1h" },
      },
    })
    const usage = {
      inputTokens: 100,
      uncachedInputTokens: 100,
      outputTokens: 10,
      cacheReadInputTokens: 0,
      cacheWrite5mInputTokens: 0,
      cacheWrite1hInputTokens: 0,
    }

    // An unresolved binding has no prices: models.dev is only read when the model resolves.
    expect(binding.costEstimator?.estimate({ usage })).toMatchObject({ status: "unpriceable" })

    const model = await binding.resolve?.()
    expect(model?.definition).not.toHaveProperty("rateCard")
    expect(model?.costEstimator?.estimate({ usage })).toMatchObject({
      status: "rated",
      money: { amountNanos: "1650000" },
    })
    const serverToolModel = await provider("claude-opus-5", {
      providerTools: [{ type: "web_search_20260209", name: "web_search" }],
    }).resolve?.()
    expect(
      serverToolModel?.costEstimator?.estimate({ usage: { inputTokens: 100, outputTokens: 10 } })
    ).toEqual({ status: "unpriceable", reason: "missing-rate-card" })
    // The model shows the card it prices with, and none where server tools make it unknown.
    expect(model?.rateCard).toMatchObject({ currency: "USD", input: expect.any(String) })
    expect(serverToolModel?.rateCard).toBeUndefined()
  })

  test("downloads models.dev prices once per catalog TTL and shares them across models", async () => {
    let downloads = 0
    const provider = createAnthropicProvider({
      fetch: async (input) => {
        if (String(input) !== MODELS_DEV_URL) return Response.json({ data: [], has_more: false })
        downloads += 1
        return Response.json(modelsDev)
      },
    })

    await Promise.all([
      provider("claude-opus-5").resolve?.(),
      provider("claude-opus-5", { reasoning: "high" }).resolve?.(),
    ])
    await provider("claude-opus-5").resolve?.({ offline: true })

    expect(downloads).toBe(1)
  })

  test("leaves models unpriced when models.dev fails, and retries a minute later", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const now = spyOn(Date, "now").mockReturnValue(0)
    let downloads = 0
    const provider = createAnthropicProvider({
      fetch: async (input) => {
        if (String(input) !== MODELS_DEV_URL) return Response.json({ data: [], has_more: false })
        downloads += 1
        return downloads === 1
          ? new Response("unavailable", { status: 503 })
          : Response.json(modelsDev)
      },
    })
    try {
      expect((await provider("claude-opus-5").resolve?.())?.rateCard).toBeUndefined()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("models.dev prices unavailable"))
      await provider("claude-opus-5").resolve?.()
      expect(downloads).toBe(1)

      now.mockReturnValue(60_000)
      expect((await provider("claude-opus-5").resolve?.())?.rateCard).toMatchObject({ input: "5" })
      expect(downloads).toBe(2)
    } finally {
      warn.mockRestore()
      now.mockRestore()
    }
  })

  test("prices a binding's own rate card without models.dev", async () => {
    let downloads = 0
    const provider = createAnthropicProvider({
      fetch: async (input) => {
        if (String(input) === MODELS_DEV_URL) downloads += 1
        return Response.json({ data: [], has_more: false })
      },
    })
    const rateCard = { currency: "USD", input: "1", output: "2" } as const

    const binding = provider("claude-opus-5", { rateCard })
    expect(binding.rateCard).toEqual(rateCard)
    expect((await binding.resolve?.())?.rateCard).toEqual(rateCard)
    expect(downloads).toBe(0)
  })

  test("retries retryable pre-stream responses and preserves pause_turn", async () => {
    let attempts = 0
    const provider = createAnthropic({
      maxRetries: 1,
      fetch: async () => {
        attempts += 1
        if (attempts === 1) {
          return Response.json(
            { error: { type: "overloaded_error", message: "try again" } },
            {
              status: 529,
              headers: { "request-id": "req-retry", "retry-after-ms": "0" },
            }
          )
        }
        return sseResponse([
          {
            type: "message_start",
            message: { id: "msg-pause", model: "claude-opus-5", usage: {} },
          },
          {
            type: "message_delta",
            delta: { stop_reason: "pause_turn" },
            usage: { output_tokens: 1 },
          },
          { type: "message_stop" },
        ])
      },
    })

    const stream = await provider("claude-opus-5").stream(request())
    expect((await collect(stream.events)).at(-1)).toMatchObject({
      type: "finish",
      finishReason: "pause",
      rawFinishReason: "pause_turn",
    })
    expect(attempts).toBe(2)
  })

  // Reproduce: drop contextWindowRejection from providerHttpError; the rejection then carries no
  // reason, and an agent turn fails instead of compacting and asking again.
  test("names a prompt too long for the model's context window", async () => {
    const provider = createAnthropic({
      maxRetries: 0,
      fetch: async () =>
        Response.json(
          {
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "prompt is too long: 215000 tokens > 200000 maximum",
            },
          },
          { status: 400 }
        ),
    })
    const error = await provider("claude-opus-5")
      .stream(request())
      .catch((value) => value)
    expect(error).toBeInstanceOf(ModelProviderError)
    expect(error).toMatchObject({
      status: 400,
      code: "invalid_request_error",
      reason: "context-window-exceeded",
    })
  })

  test("sanitizes HTTP failures and validates convenience defaults", async () => {
    const provider = createAnthropic({
      maxRetries: 0,
      fetch: async () =>
        new Response("<html>private proxy details</html>", {
          status: 502,
          headers: { "content-type": "text/html", "request-id": "req-failure" },
        }),
    })
    const error = await provider("claude-opus-5")
      .stream(request())
      .catch((value) => value)
    expect(error).toBeInstanceOf(ModelProviderError)
    expect(String(error)).toContain("HTTP 502")
    expect(String(error)).not.toContain("private proxy details")
    expect(error).toMatchObject({ requestId: "req-failure", retryable: true })
    expect(() => createAnthropic({ baseUrl: "file:///tmp/anthropic" })).toThrow("Invalid base URL")
    expect(() => provider("   ")).toThrow("Model id must not be empty")
    expect(() => provider("claude-opus-5", { maxOutputTokens: 0 })).toThrow(
      "maxOutputTokens must be a positive integer"
    )
    expect(() => provider("claude-haiku-4-5-20251001", { maxOutputTokens: 128_000 })).toThrow(
      "must not exceed model 'claude-haiku-4-5-20251001' maximum (64000)"
    )
    const streamErrorProvider = createAnthropic({
      fetch: async () =>
        sseResponse([
          {
            type: "error",
            error: { type: "overloaded_error", message: "Provider overloaded" },
          },
        ]),
    })
    const streamError = await streamErrorProvider("claude-opus-5").stream(request())
    const streamEvents = await collect(streamError.events)
    expect(streamEvents[0]).toMatchObject({
      type: "error",
      error: { name: "ModelProviderError", code: "overloaded_error" },
    })
    expect(anthropic.providerId).toBe("anthropic")
  })
})

function answerOutput(): ModelOutput<{ answer: string }> {
  return {
    name: "answer",
    schema: {
      type: "object",
      properties: { answer: { type: "string", pattern: "^yes$" } },
      required: ["answer"],
      additionalProperties: false,
    },
    validate(value: unknown): { answer: string } {
      if (
        typeof value !== "object" ||
        value === null ||
        (value as { answer?: unknown }).answer !== "yes"
      ) {
        throw new TypeError("answer must be yes")
      }
      return { answer: "yes" }
    },
  }
}
// Regression proof: remove classification around fetch or body reads; offline recovery is bypassed.
test("distinguishes unavailable Anthropic catalogs from malformed metadata", async () => {
  for (const fetch of [
    async () => {
      throw new TypeError("network unavailable")
    },
    async () => new Response("unavailable", { status: 503 }),
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError("catalog body disconnected"))
          },
        })
      ),
  ]) {
    await expect(createAnthropic({ fetch }).catalog.list()).rejects.toBeInstanceOf(
      ModelCatalogUnavailableError
    )
  }
  try {
    await createAnthropic({ fetch: async () => Response.json({ wrong: [] }) }).catalog.list()
    throw new Error("Expected malformed catalog to fail")
  } catch (error) {
    expect(error).toBeInstanceOf(ModelProviderError)
    expect(error).not.toBeInstanceOf(ModelCatalogUnavailableError)
  }
  await expect(
    createAnthropic({ fetch: async () => new Response("not JSON") }).catalog.list()
  ).rejects.toBeInstanceOf(SyntaxError)
})

test("carries a default reasoning set on the model binding", async () => {
  const provider = createAnthropic({ apiKey: "test", fetch: async () => Response.json({}) })
  const model = provider("claude-opus-5", { reasoning: "high" })

  expect(model.defaultReasoning).toBe("high")
  expect((await model.resolve?.({ offline: true }))?.defaultReasoning).toBe("high")
  expect(provider("claude-opus-5").defaultReasoning).toBeUndefined()
  expect(() => provider("claude-opus-5", { reasoning: "extreme" as unknown as "high" })).toThrow(
    "[SixbAnthropic] reasoning must be one of:"
  )
})

test("exposes the binding's output limit only when the binding sets one", async () => {
  // Proven by removal: drop the `this.maxOutputTokens` assignment from the model constructor.
  const provider = createAnthropic({ apiKey: "test", fetch: async () => Response.json({}) })
  const model = provider("claude-opus-5", { maxOutputTokens: 64_000 })

  expect(model.maxOutputTokens).toBe(64_000)
  expect((await model.resolve?.({ offline: true }))?.maxOutputTokens).toBe(64_000)
  // The model maximum still bounds every request, but it is not the developer's choice.
  expect(provider("claude-opus-5").maxOutputTokens).toBeUndefined()
})

test("keeps the binding's own name and description over the live catalog's", async () => {
  // Proven by removal: drop the defineLanguageModelLabel spread from the model constructor.
  const provider = createAnthropic({
    apiKey: "test",
    fetch: async () =>
      Response.json({
        data: [
          {
            id: "claude-opus-5",
            type: "model",
            display_name: "Claude Opus 5",
            max_input_tokens: 1_000_000,
            capabilities: {},
          },
        ],
        has_more: false,
      }),
  })
  const label = { name: "Opus", description: "For the hardest analyses." }
  const model = provider("claude-opus-5", label)

  expect(model.definition).toMatchObject(label)

  const resolved = await model.resolve?.()
  expect(resolved?.definition).toMatchObject({ ...label, maxInputTokens: 1_000_000 })
  expect((await provider("claude-opus-5").resolve?.())?.definition.name).toBe("Claude Opus 5")

  expect(() => provider("claude-opus-5", { name: "" })).toThrow(
    "[SixbAnthropic] name must be a nonempty trimmed string."
  )
})
