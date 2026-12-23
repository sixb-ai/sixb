import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { runModelLoop } from "@sixb/core/internal/agents"
import {
  defineLanguageModel,
  estimateModelReservation,
  type LanguageModel,
  type LanguageModelStreamEvent,
  type ModelCostEstimator,
  ModelProviderError,
  rateModelCall,
} from "@sixb/core/models"
import { type AiLimitPolicyStatus, InMemoryStorage } from "@sixb/core/storage"
import { createTestAgentExecution } from "@sixb/core/testing"
import { MODEL_CALL_RETRY } from "../src/agents/model-call-retry"
import { createAiModelCallLimitController } from "../src/models/execution/model-call-limits"
import { AiModelCallRecorder } from "../src/models/execution/model-call-recorder"

const projectId = "limits-runtime"
const executionId = "test_agent_execution:run"
const rateCard = { currency: "USD", input: "1", output: "1" } as const
const catalogEstimator: ModelCostEstimator = {
  estimate: ({ usage }) => rateModelCall({ usage, rateCard }),
  estimateReservation: (tokens) => estimateModelReservation({ ...tokens, rateCard }),
}

async function setup(
  events: () => AsyncIterable<LanguageModelStreamEvent>,
  costEstimator = catalogEstimator
) {
  const storage = new InMemoryStorage()
  await createTestAgentExecution(storage, {
    projectId,
    executionId,
    runId: "run",
  })
  const controller = createAiModelCallLimitController({ storage, projectId, requesterGroupIds: [] })
  const recorder = new AiModelCallRecorder({
    storage,
    projectId,
    executionId,
    attempt: 1,
    requesterGroupIds: [],
    limits: controller,
  })
  let providerCalls = 0
  let reservedAtCall: readonly AiLimitPolicyStatus[] = []
  const model: LanguageModel = {
    providerId: "test",
    modelId: "model",
    definition: defineLanguageModel({
      kind: "language",
      providerId: "test",
      modelId: "model",
      capabilities: {},
    }),
    costEstimator,
    async stream() {
      providerCalls++
      reservedAtCall = await storage.aiLimits.listPolicyStatuses({ projectId })
      return { events: events() }
    },
  }
  let callIndex = 0
  const run = (signal = new AbortController().signal) =>
    runModelLoop({
      model: recorder.wrapModel(model),
      messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
      tools: [],
      maxSteps: 2,
      // As the agent asks: all its model can write.
      maxOutputTokens: 128_000,
      signal,
      generateCallId: () => `call-${++callIndex}`,
    })
  return {
    storage,
    recorder,
    model,
    run,
    reservedAtCall: () => reservedAtCall,
    providerCalls: () => providerCalls,
  }
}

describe("model runtime reservations", () => {
  // Removal proof: bypass wrapModel admission/reconciliation and run this file; these guards fail.
  test("rechecks capacity before each continuation and reconciles the completed call", async () => {
    const context = await setup(async function* () {
      yield { type: "stream-start" }
      yield { type: "finish", finishReason: "pause", usage: { inputTokens: 1000, outputTokens: 0 } }
    })
    await context.storage.aiLimits.createPolicy({
      id: "tokens",
      projectId,
      subject: { type: "project" },
      limit: { meter: "tokens.total", amount: 4500 },
    })
    await expect(context.run()).rejects.toMatchObject({ code: "ai.usage_limit_exceeded" })
    expect(context.providerCalls()).toBe(1)
    expect(() => context.recorder.assertHealthy()).toThrow(
      expect.objectContaining({ code: "ai.usage_limit_exceeded" })
    )
    expect((await context.storage.aiLimits.listPolicyStatuses({ projectId }))[0]).toMatchObject({
      consumption: { actual: { amount: 1000 }, reserved: { amount: 0 } },
    })
  })
  test("admits a priced model and replaces its cost reservation with observed consumption", async () => {
    const context = await setup(async function* () {
      yield { type: "stream-start" }
      yield { type: "finish", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5 } }
    })
    await context.storage.aiLimits.createPolicy({
      id: "cost",
      projectId,
      subject: { type: "project" },
      limit: {
        meter: "cost.catalogEstimated",
        amount: { currency: "USD", amountNanos: "1000000000" },
      },
    })
    await context.run()
    const reservedCost = context.reservedAtCall()[0]?.consumption.reserved
    if (reservedCost?.meter !== "cost.catalogEstimated")
      throw new Error("Expected cost reservation")
    expect(BigInt(reservedCost.amount.amountNanos)).toBeGreaterThan(0n)
    expect(context.providerCalls()).toBe(1)
    expect((await context.storage.aiLimits.listPolicyStatuses({ projectId }))[0]).toMatchObject({
      accountingStatus: "complete",
      consumption: {
        actual: { amount: { amountNanos: "15000" } },
        reserved: { amount: { amountNanos: "0" } },
      },
    })
  })
  test("counts only the input of a call that fails before it writes", async () => {
    const context = await setup(async function* () {
      yield { type: "stream-start" }
      throw new Error("connection lost")
    })
    await context.storage.aiLimits.createPolicy({
      id: "tokens",
      projectId,
      subject: { type: "project" },
      limit: { meter: "tokens.total", amount: 4500 },
    })
    await expect(context.run()).rejects.toThrow("connection lost")
    const [status] = await context.storage.aiLimits.listPolicyStatuses({ projectId })
    expect(status).toMatchObject({
      accountingStatus: "unavailable",
      consumption: { actual: { amount: 0 }, reserved: { amount: 0 } },
    })
    const reserved = context.reservedAtCall()[0]?.consumption.reserved
    if (reserved?.meter !== "tokens.total") throw new Error("Expected a token reservation")
    expect(reserved.amount).toBeGreaterThan(4_096)
    expect(status?.consumption.unknown).toMatchObject({ amount: reserved.amount - 4_096 })
  })

  // Removal proof: mark every call that fails to open unknown in AiModelCallRecorder.wrapModel; the
  // refused one counts as what it reserved.
  test.each([
    ["refused by its provider uses nothing of a limit", 429, 1],
    ["failed by its provider's server keeps its reservation", 502, 0],
  ])("a call %s", async (_, status, recorded) => {
    const context = await setup(() => {
      throw new ModelProviderError("no answer", "test", "model", { status })
    })
    await context.storage.aiLimits.createPolicy({
      id: "tokens",
      projectId,
      subject: { type: "project" },
      limit: { meter: "tokens.total", amount: 1_000_000 },
    })

    expect(await context.run().catch((error) => error)).toMatchObject({ status })

    const reserved = context.reservedAtCall()[0]?.consumption.reserved
    if (reserved?.meter !== "tokens.total") throw new Error("Expected a token reservation")
    expect(reserved.amount).toBeGreaterThan(4_096)
    expect(await context.storage.aiLimits.listPolicyStatuses({ projectId })).toMatchObject([
      {
        consumption: {
          actual: { amount: 0 },
          reserved: { amount: 0 },
          unknown: { amount: recorded === 1 ? 0 : reserved.amount },
        },
      },
    ])
    expect(
      await context.storage.aiUsage.summarizeExecution({ projectId, executionId })
    ).toMatchObject({ modelCallCount: recorded })
  })

  // An answer stopped on the way never says what it used. Removal proofs: skip `delta` in
  // LanguageModelCallMeter.accept, and it counts as its input alone; return what the call reserved in
  // unknownAiLimitAmount, and it counts as its reservation.
  test("a stopped answer counts as what it wrote", async () => {
    const stop = new AbortController()
    const context = await setup(async function* () {
      yield { type: "stream-start" }
      yield { type: "reasoning-start", id: "thought" }
      yield { type: "reasoning-delta", id: "thought", delta: "a".repeat(1_600) }
      yield { type: "reasoning-end", id: "thought" }
      yield { type: "tool-input-start", id: "tool", toolName: "write" }
      yield { type: "tool-input-delta", id: "tool", delta: "a".repeat(800) }
      yield { type: "text-start", id: "answer" }
      stop.abort()
      yield { type: "text-delta", id: "answer", delta: "é".repeat(400) }
    })
    const { aiLimits, aiUsage } = context.storage
    const project = { projectId, subject: { type: "project" } } as const
    await aiLimits.createPolicy({
      ...project,
      id: "cost",
      limit: {
        meter: "cost.catalogEstimated",
        amount: { currency: "USD", amountNanos: "1000000000" },
      },
    })
    await aiLimits.createPolicy({
      ...project,
      id: "tokens",
      limit: { meter: "tokens.total", amount: 1_000_000 },
    })

    expect(await context.run(stop.signal)).toMatchObject({ status: "aborted" })

    const reserved = context.reservedAtCall()[1]?.consumption.reserved
    if (reserved?.meter !== "tokens.total") throw new Error("Expected a token reservation")
    const tokens = reserved.amount - 4_096 + 800
    expect(await aiLimits.listPolicyStatuses({ projectId })).toMatchObject([
      {
        accountingStatus: "unavailable",
        consumption: {
          reserved: { amount: { amountNanos: "0" } },
          // The rate card charges a dollar per million tokens, a thousand nanos each.
          unknown: { amount: { amountNanos: String(tokens * 1_000) } },
        },
      },
      {
        accountingStatus: "unavailable",
        consumption: { reserved: { amount: 0 }, unknown: { amount: tokens } },
      },
    ])
    // An estimate is no usage: the call's own stays unknown.
    expect(await aiUsage.getLatestForExecution({ projectId, executionId })).toMatchObject({
      callId: "call-1",
      usage: {},
    })
  })

  // A long conversation is mostly read from cache, far below the rate a reservation assumes. Removal
  // proof: drop inputUsage in LanguageModelCallMeter.accept; the prompt counts as Sixb estimated it,
  // at the highest rate.
  test("a stopped answer counts the prompt its provider counted, at the rates it bills it", async () => {
    const cached = { ...rateCard, cacheReadInput: "0.1", cacheWriteInput1h: "2" }
    const stop = new AbortController()
    const context = await setup(
      async function* () {
        yield { type: "stream-start" }
        yield {
          type: "response-metadata",
          inputUsage: {
            inputTokens: 150_000,
            uncachedInputTokens: 1_000,
            cacheReadInputTokens: 147_000,
            cacheWriteInputTokens: 2_000,
            cacheWrite5mInputTokens: 0,
            cacheWrite1hInputTokens: 2_000,
          },
        }
        yield { type: "text-start", id: "answer" }
        stop.abort()
        yield { type: "text-delta", id: "answer", delta: "a".repeat(3_200) }
      },
      {
        estimate: ({ usage }) => rateModelCall({ usage, rateCard: cached }),
        estimateReservation: (tokens) => estimateModelReservation({ ...tokens, rateCard: cached }),
      }
    )
    const { aiLimits, aiUsage } = context.storage
    const project = { projectId, subject: { type: "project" } } as const
    await aiLimits.createPolicy({
      ...project,
      id: "cost",
      limit: {
        meter: "cost.catalogEstimated",
        amount: { currency: "USD", amountNanos: "1000000000" },
      },
    })
    await aiLimits.createPolicy({
      ...project,
      id: "tokens",
      limit: { meter: "tokens.total", amount: 1_000_000 },
    })

    expect(await context.run(stop.signal)).toMatchObject({ status: "aborted" })

    // 1,000 at $1, 147,000 at $0.10, 2,000 at $2 and 800 written at $1, a million tokens each.
    expect(await aiLimits.listPolicyStatuses({ projectId })).toMatchObject([
      { consumption: { unknown: { amount: { amountNanos: "20500000" } } } },
      { consumption: { unknown: { amount: 150_800 } } },
    ])
    expect(await aiUsage.getLatestForExecution({ projectId, executionId })).toMatchObject({
      usage: {},
    })
  })

  // As when a gateway answers with a model the card does not price. Removal proof: have endEstimates
  // read writtenOutputTokens alone; the long answer counts as the 4,096 tokens it reserved.
  test("an answer counted by its provider, but of unknown cost, counts for all it wrote", async () => {
    const context = await setup(
      async function* () {
        yield { type: "stream-start" }
        const usage = { inputTokens: 10, outputTokens: 20_000 }
        yield { type: "finish", finishReason: "stop", usage }
      },
      {
        ...catalogEstimator,
        estimate: () => ({ status: "unpriceable", reason: "missing-rate-card" }),
      }
    )
    await context.storage.aiLimits.createPolicy({
      id: "cost",
      projectId,
      subject: { type: "project" },
      limit: {
        meter: "cost.catalogEstimated",
        amount: { currency: "USD", amountNanos: "1000000000" },
      },
    })

    await context.run()

    expect(await context.storage.aiLimits.listPolicyStatuses({ projectId })).toMatchObject([
      { consumption: { unknown: { amount: { amountNanos: "20010000" } } } },
    ])
  })

  // Removal proofs: leave writtenOutputTokens out of a finished call in LanguageModelCallMeter.end,
  // and the answer without usage counts as its reservation; push the price as it comes in
  // reservationEstimates, and the call with the bad one fails, unrecorded.
  test.each<[string, LanguageModelStreamEvent[], ModelCostEstimator]>([
    [
      "finished without its usage",
      [{ type: "finish", finishReason: "stop", usage: {} }],
      catalogEstimator,
    ],
    [
      "cut off, with a price no limit can use",
      [],
      {
        ...catalogEstimator,
        estimateReservation: () => ({ currency: "USD", amountNanos: "787.75" }),
      },
    ],
  ])("an answer %s counts as what it wrote", async (_, ending, costEstimator) => {
    const stop = new AbortController()
    const context = await setup(async function* () {
      yield { type: "stream-start" }
      yield { type: "text-start", id: "answer" }
      if (ending.length === 0) stop.abort()
      yield { type: "text-delta", id: "answer", delta: "a".repeat(3_200) }
      yield { type: "text-end", id: "answer" }
      yield* ending
    }, costEstimator)
    await context.storage.aiLimits.createPolicy({
      id: "tokens",
      projectId,
      subject: { type: "project" },
      limit: { meter: "tokens.total", amount: 1_000_000 },
    })

    expect(await context.run(stop.signal)).toMatchObject({
      status: ending.length === 0 ? "aborted" : "completed",
    })

    const reserved = context.reservedAtCall()[0]?.consumption.reserved
    if (reserved?.meter !== "tokens.total") throw new Error("Expected a token reservation")
    expect(await context.storage.aiLimits.listPolicyStatuses({ projectId })).toMatchObject([
      {
        accountingStatus: "unavailable",
        consumption: {
          reserved: { amount: 0 },
          unknown: { amount: reserved.amount - 4_096 + 800 },
        },
      },
    ])
  })
})

describe("a model call that lost its connection, asked again", () => {
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  const reset = () =>
    Object.assign(new TypeError("ECONNRESET: The socket connection was closed."), {
      code: "ECONNRESET",
    })

  /** Run the loop with fake timers, waiting out the one pause it makes before it asks again. */
  async function outlastPause<T>(run: () => Promise<T>): Promise<T> {
    jest.useFakeTimers()
    const paused = Promise.withResolvers<void>()
    spyOn(console, "warn").mockImplementation(() => paused.resolve())

    const result = run()
    await paused.promise
    // The pause starts a moment after its warning when the lost call had streamed something.
    while (jest.getTimerCount() === 0) await Promise.resolve()
    jest.advanceTimersByTime(MODEL_CALL_RETRY.maxMs)
    return result
  }

  async function tokenLimit(storage: InMemoryStorage, amount = 1_000_000) {
    await storage.aiLimits.createPolicy({
      id: "tokens",
      projectId,
      subject: { type: "project" },
      limit: { meter: "tokens.total", amount },
    })
  }

  // The retry is a new call: replayed inside the lost one (one call ID, one admission), the lost
  // call, which may have been billed, would leave the ledger. Reproduce the check: drop the
  // connectionLost retry in runModelLoop; the run then fails with the reset.
  test("records the lost call with its usage unknown, and the call that answers with its own", async () => {
    let opened = 0
    const context = await setup(async function* () {
      opened += 1
      yield { type: "stream-start" }
      if (opened === 1) throw reset()
      yield { type: "finish", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5 } }
    })

    expect(await outlastPause(context.run)).toMatchObject({ status: "completed" })

    expect(context.providerCalls()).toBe(2)
    expect(
      await context.storage.aiUsage.summarizeExecution({ projectId, executionId })
    ).toMatchObject({
      modelCallCount: 2,
      // Never free: one call's usage is unknown, so the execution's is not complete.
      usage: { reportingStatus: "partial" },
    })
    expect(
      await context.storage.aiUsage.getLatestForExecution({ projectId, executionId })
    ).toMatchObject({ callId: "call-2", usage: { inputTokens: 10, outputTokens: 5 } })
  })

  // The lost call counts as what it wrote, so asking again never gets around a limit.
  // Removal proof: release the estimate in reconcileEstimateCounters whatever the entry's
  // accountingStatus; the small limit admits the second call.
  test.each([
    ["runs under a limit with room for both", 1_000_000, "completed", 2],
    ["is refused by a limit the lost call used up", 5000, "ai.usage_limit_exceeded", 1],
  ])("%s", async (_, limit, outcome, providerCalls) => {
    let opened = 0
    const context = await setup(async function* () {
      opened += 1
      yield { type: "stream-start" }
      if (opened === 1) {
        yield { type: "text-start", id: "answer" }
        yield { type: "text-delta", id: "answer", delta: "a".repeat(4_000) }
        throw reset()
      }
      yield { type: "finish", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5 } }
    })
    await tokenLimit(context.storage, limit)

    const result = await outlastPause(() =>
      context.run().catch((error: { readonly code?: string }) => ({ status: error.code }))
    )

    expect(result).toMatchObject({ status: outcome })
    expect(context.providerCalls()).toBe(providerCalls)
  })

  test("keeps the reservation of a call lost before it answered, which records nothing", async () => {
    let opened = 0
    const context = await setup(() => {
      opened += 1
      if (opened === 1) throw reset()
      return (async function* () {
        yield { type: "stream-start" } as const
        yield {
          type: "finish",
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 5 },
        } as const
      })()
    })
    await tokenLimit(context.storage)

    expect(await outlastPause(context.run)).toMatchObject({ status: "completed" })

    expect(context.providerCalls()).toBe(2)
    expect(
      await context.storage.aiUsage.summarizeExecution({ projectId, executionId })
    ).toMatchObject({ modelCallCount: 1 })
    const [status] = await context.storage.aiLimits.listPolicyStatuses({ projectId })
    expect(status).toMatchObject({ consumption: { actual: { amount: 15 } } })
    expect(status?.consumption.unknown.amount).toBeGreaterThan(4096)
  })
})
