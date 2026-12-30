import { describe, expect, test } from "bun:test"
import {
  type AgentToolDefinition,
  AgentToolPublicError,
  type AgentToolRunContext,
  defineAgentTool,
  defineConnector,
  noopLogger,
  stringEnum,
} from "@sixb/core"
import {
  agentToolSpec,
  runAgentTool,
  runModelLoop,
  toModelMessages,
} from "@sixb/core/internal/agents"
import type { ModelAssistantPart, ModelStep, ProviderData } from "@sixb/core/models"
import {
  agentToolErrorText,
  agentTraceFromModelSteps,
  agentTraceFromStepContent,
  CANCELLED_TOOL_RESULT_TEXT,
  projectModelTools,
} from "../src/model-adapters"
import { WorkerTestModel } from "./worker-model-fixture"

const run = { kind: "conversation" as const, id: "run-1", threadId: "thread-1" }
const toolRuntime = {
  attachments: {
    async open() {
      throw new Error("unused")
    },
  },
}

/** The tools as a run offers them, each call run as a session runs it: by runAgentTool. */
function toolsOf(
  definitions: readonly AgentToolDefinition[],
  options: { readonly sixb?: AgentToolRunContext["sixb"] } = {}
) {
  return projectModelTools({
    specs: definitions.map((definition) => agentToolSpec(definition, new Map())),
    runId: run.id,
    contextDirectory: ".sixb/agent",
    fileBytesLeft: () => Number.MAX_SAFE_INTEGER,
    callTool: (call, { signal }) => {
      const definition = definitions.find((each) => each.name === call.toolName)
      if (!definition) throw new Error(`No tool '${call.toolName}'.`)
      return runAgentTool({
        definition,
        valueTypesById: new Map(),
        call,
        signal,
        run,
        sixb: options.sixb ?? ({} as AgentToolRunContext["sixb"]),
        logger: noopLogger,
        attachments: toolRuntime.attachments,
        files: {
          async put() {
            throw new Error("unused")
          },
        },
      })
    },
    installFiles: async () => {},
    toolResultToModelOutput: () => ({ type: "text" as const, value: "unused" }),
  })
}

function modelStep(content: readonly ModelAssistantPart[]): ModelStep {
  return {
    responseId: "response-1",
    finishReason: "stop",
    usage: {},
    cost: { status: "unpriceable", reason: "missing-rate-card" },
    content,
  }
}

describe("owned model adapters", () => {
  // Regression proof: return response.content as partialContent after pushing the completed step.
  test("retains a tool outcome exactly once when execution races with cancellation", async () => {
    const abort = new AbortController()
    const model = new WorkerTestModel()
    model.stream = async () => ({
      events: (async function* () {
        yield { type: "stream-start" } as const
        yield { type: "tool-call", toolCallId: "tool-1", toolName: "save", input: "{}" } as const
        yield { type: "finish", finishReason: "tool-calls", usage: {} } as const
      })(),
    })
    const result = await runModelLoop({
      model,
      messages: [],
      tools: [
        {
          name: "save",
          description: "Save",
          inputSchema: { type: "object" },
          parseInput: (value) => value,
          async execute() {
            abort.abort()
            return "saved"
          },
          errorText: () => "failed",
        },
      ],
      maxSteps: 2,
      signal: abort.signal,
    })
    expect(result.status).toBe("aborted")
    if (result.status !== "aborted") throw new Error("Expected cancellation")
    expect(result.partialContent).toEqual([])
    expect(agentTraceFromModelSteps(result.steps)).toEqual([
      { type: "step-start" },
      {
        type: "tool-call",
        toolCallId: "tool-1",
        toolName: "save",
        input: {},
        state: "output-available",
        output: "saved",
      },
    ])
  })

  test("offers a tool's spec and runs its call where the project is, with the run's input", async () => {
    const connectorDefinition = defineConnector("knowledge", {
      type: "knowledge",
      connect() {
        return { search: (query: string) => [`found:${query}`] }
      },
    })
    const client = await connectorDefinition.adapter.connect()
    const resolve = Object.assign(async () => client, {
      connections() {
        throw new Error("unused")
      },
    }) as AgentToolRunContext["sixb"]["connector"]
    const definition = defineAgentTool("search_knowledge")
      .description("Search project knowledge.")
      .input({ query: "string", limit: "integer", mode: stringEnum(["quick", "deep"]) })
      .run(async ({ input, signal, run, sixb, attachments }) => ({
        results: (await sixb.connector(connectorDefinition)).search(input.query),
        limit: input.limit,
        mode: input.mode,
        frozen: Object.isFrozen(input),
        aborted: signal.aborted,
        run,
        runAttachments: attachments === toolRuntime.attachments,
      }))
    const [tool] = toolsOf([definition], {
      sixb: { connector: resolve } as AgentToolRunContext["sixb"],
    })

    expect(tool?.inputSchema).toEqual({
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer" },
        mode: { enum: ["quick", "deep"] },
      },
      required: ["query", "limit", "mode"],
      additionalProperties: false,
    })
    const parsed = tool?.parseInput({ query: "sixb", limit: 2, mode: "quick" })
    await expect(
      tool?.execute(parsed, {
        signal: new AbortController().signal,
        callId: "call-1",
        toolCallId: "tool-call-1",
      })
    ).resolves.toEqual({
      results: ["found:sixb"],
      limit: 2,
      mode: "quick",
      frozen: true,
      aborted: false,
      run,
      runAttachments: true,
    })
  })

  // Guard proof: drop the input check from runAgentTool; the handler then runs with `text: 42`.
  test("rejects duplicate names, and input the tool's schema refuses, where the call runs", async () => {
    let ran = false
    const definition = defineAgentTool("echo")
      .description("Echo text.")
      .input({ text: "string" })
      .run(({ input }) => {
        ran = true
        return input
      })
    expect(() => toolsOf([definition, definition])).toThrow("duplicate selected tool name 'echo'")

    const [tool] = toolsOf([definition])
    expect(() => tool?.parseInput("not an object")).toThrow()
    const refused = await tool
      ?.execute(tool.parseInput({ text: 42 }), {
        signal: new AbortController().signal,
        callId: "call-1",
        toolCallId: "tool-call-1",
      })
      .catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(AgentToolPublicError)
    expect(ran).toBe(false)
  })

  test("keeps public tool errors safe and redacts internal failures", async () => {
    const safe = new AgentToolPublicError("Safe diagnostic")
    expect(agentToolErrorText(safe)).toBe("Safe diagnostic")
    expect(agentToolErrorText(new Error("secret"))).toBe("An error occurred.")

    const definition = defineAgentTool("fail")
      .description("Fail safely.")
      .input({})
      .run(() => {
        throw safe
      })
    const [tool] = toolsOf([definition])
    await expect(
      tool?.execute(
        {},
        {
          signal: new AbortController().signal,
          callId: "call-2",
          toolCallId: "tool-call-2",
        }
      )
    ).rejects.toBe(safe)
  })

  test("converts model steps into durable text, replay state, and folded tool outcomes", () => {
    const steps: ModelStep[] = [
      {
        responseId: "response-1",
        finishReason: "tool-calls",
        usage: {},
        cost: { status: "unpriceable", reason: "missing-rate-card" },
        content: [
          { type: "reasoning", text: "think", providerData: { signature: "signed" } },
          {
            type: "tool-call",
            toolCallId: "tool-1",
            toolName: "search",
            input: { query: "sixb" },
          },
          {
            type: "tool-result",
            toolCallId: "tool-1",
            toolName: "search",
            output: { type: "json", value: { hits: 2 } },
          },
          { type: "provider-state", providerId: "openresponses", data: { id: "item-1" } },
        ],
      },
      {
        responseId: "response-2",
        finishReason: "stop",
        usage: {},
        cost: { status: "unpriceable", reason: "missing-rate-card" },
        content: [{ type: "text", text: "done" }],
      },
    ]

    expect(agentTraceFromModelSteps(steps)).toEqual([
      { type: "step-start" },
      { type: "reasoning", text: "think", providerMetadata: { signature: "signed" } },
      {
        type: "tool-call",
        toolCallId: "tool-1",
        toolName: "search",
        input: { query: "sixb" },
        state: "output-available",
        output: { hits: 2 },
      },
      { type: "provider-state", providerId: "openresponses", data: { id: "item-1" } },
      { type: "step-start" },
      { type: "text", text: "done" },
    ])
  })

  test("preserves normalized metadata, signed replay state, and original tool output", () => {
    // Regression proof: drop originalOutput, modelOutput or providerData from trace projection.
    const normalized = { anthropic: { signature: "signed", caller: { toolName: "search" } } }
    const providerData: ProviderData = normalized
    const content: ModelAssistantPart[] = [
      { type: "reasoning", text: "think", providerData },
      { type: "text", text: "searching", providerData },
      { type: "provider-state", providerId: "anthropic", data: { id: "opaque" } },
      {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "tool-search",
        input: {},
        dynamic: true,
        providerExecuted: true,
        providerData,
      },
      {
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "tool-search",
        output: { type: "text", value: "projected for model" },
        originalOutput: { hits: 2 },
      },
    ]
    const trace = agentTraceFromModelSteps([modelStep(content)])
    expect(trace).toStrictEqual([
      { type: "step-start" },
      { type: "reasoning", text: "think", providerMetadata: normalized },
      { type: "text", text: "searching", providerMetadata: normalized },
      { type: "provider-state", providerId: "anthropic", data: { id: "opaque" } },
      {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "tool-search",
        input: {},
        dynamic: true,
        providerExecuted: true,
        providerMetadata: normalized,
        state: "output-available",
        output: { hits: 2 },
        modelOutput: { type: "text", value: "projected for model" },
      },
    ])
    expect(toModelMessages([{ role: "assistant", parts: trace }])).toEqual([
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "think", providerData: normalized },
          { type: "text", text: "searching", providerData: normalized },
          content[2],
          {
            type: "tool-call",
            toolCallId: "call-1",
            toolName: "tool-search",
            input: {},
            providerExecuted: true,
            providerData: normalized,
          },
          {
            type: "tool-result",
            toolCallId: "call-1",
            toolName: "tool-search",
            output: { type: "text", value: "projected for model" },
          },
        ],
      },
    ])
  })

  test("preserves terminal tool errors and distinguishes missing results from cancellation", () => {
    // Regression proof: use the completed-step fallback for partial content; cancellation changes.
    const call = {
      type: "tool-call",
      toolCallId: "call-1",
      toolName: "search",
      input: null,
    } as const
    const step = modelStep([
      call,
      {
        type: "tool-result",
        toolCallId: "call-1",
        toolName: "search",
        output: { type: "error-json", value: { error: "unavailable" } },
      },
    ])
    expect(agentTraceFromModelSteps([step])).toEqual([
      { type: "step-start" },
      {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "search",
        input: null,
        state: "output-error",
        errorText: '{"error":"unavailable"}',
      },
    ])
    expect(
      agentTraceFromStepContent([call], { missingToolResultText: CANCELLED_TOOL_RESULT_TEXT })
    ).toEqual([
      { type: "step-start" },
      {
        type: "tool-call",
        toolCallId: "call-1",
        toolName: "search",
        input: null,
        state: "output-error",
        errorText: "Tool execution was cancelled.",
      },
    ])
    expect(agentTraceFromModelSteps([modelStep([call])])[1]).toMatchObject({
      state: "output-error",
      errorText: "Tool call did not produce a result.",
    })
  })
})

describe("a replayed reasoning item's billed tokens", () => {
  // Reproduce: drop `tokens` from the provider-state case of agentTraceFromModelSteps, or of
  // toModelMessages in core's adapters.ts; a thread's next turn then weighs the reasoning it
  // replays as its JSON, two to four times what its provider bills.
  test("survive the stored message, and come back in the next turn's request", () => {
    const reasoning: ModelAssistantPart = {
      type: "provider-state",
      providerId: "openai",
      data: { item: { type: "reasoning", summary: [], encrypted_content: "g".repeat(4_400) } },
      tokens: 185,
    }

    const stored = agentTraceFromModelSteps([modelStep([reasoning])])
    expect(stored).toContainEqual(reasoning)
    expect(toModelMessages([{ role: "assistant", parts: stored }])).toEqual([
      { role: "assistant", content: [reasoning] },
    ])
  })
})
