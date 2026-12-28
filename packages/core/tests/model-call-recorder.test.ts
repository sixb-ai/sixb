import { describe, expect, test } from "bun:test"
import {
  defineLanguageModel,
  type LanguageModel,
  type LanguageModelStreamEvent,
  type ModelCallEndEvent,
  rateModelCall,
} from "@sixb/core/models"
import { AiUsageStorageError, InMemoryStorage } from "@sixb/core/storage"
import { ModelUsageRecordingError } from "../src/models/execution/errors"
import { recordAiModelCallAccounting } from "../src/models/execution/model-call-accounting"
import { createAiModelCallLimitController } from "../src/models/execution/model-call-limits"
import { AiModelCallRecorder } from "../src/models/execution/model-call-recorder"
import type {
  ModelCallAccountingInput,
  ModelCallAccountingStorage,
} from "../src/models/execution/types"

const occurredAt = new Date("2026-07-01T12:00:00.000Z")
const executionId = "test_request_execution:request_1"

function callEndEvent(): ModelCallEndEvent {
  return {
    callId: "call_1",
    providerId: "gateway",
    modelId: "openai/gpt-5",
    requestedReasoning: "high",
    responseModelId: "openai/gpt-5-2026-08-01",
    usage: {
      inputTokens: 12,
      outputTokens: 8,
      uncachedInputTokens: 9,
      cacheReadInputTokens: 3,
      cacheWriteInputTokens: 1,
      textOutputTokens: 6,
      reasoningOutputTokens: 2,
      raw: {
        input_tokens: 12,
        output_tokens: 8,
        provider_meter: 4,
      },
    },
    responseId: "response_1",
    providerIds: { generationId: "gen_1", requestId: "req_1" },
    cost: {
      status: "reported",
      money: { currency: "USD", amountNanos: "42000" },
      providerId: "gateway",
    },
    route: { providerId: "openai", modelId: "openai/gpt-5-2026-08-01" },
  }
}

function recorder(
  storage: ModelCallAccountingStorage,
  internals: ConstructorParameters<typeof AiModelCallRecorder>[1] = {}
): AiModelCallRecorder {
  return new AiModelCallRecorder(
    {
      storage,
      projectId: "project_1",
      executionId,
      attempt: 2,
      requesterGroupIds: ["support", "engineering"],
      limits: createAiModelCallLimitController({
        storage,
        projectId: "project_1",
        requesterGroupIds: ["support", "engineering"],
      }),
    },
    internals
  )
}

async function seededStorage() {
  const storage = new InMemoryStorage()
  await storage.executions.create({
    id: executionId,
    projectId: "project_1",
    executor: { type: "request", requestId: "request_1" },
    source: { type: "http", requestId: "request_1" },
    correlationId: "request_1",
    authorizationRef: { type: "disabled" },
  })
  return storage
}

describe("AiModelCallRecorder", () => {
  test.each(["aiUsage", "aiCosts", "aiLimits"] as const)(
    "requires %s before inference can start",
    (missing) => {
      // Removal proof: remove requireAccountingCapabilities from the recorder constructor.
      const storage = new InMemoryStorage()
      const incomplete = {
        aiUsage: storage.aiUsage,
        aiCosts: storage.aiCosts,
        aiLimits: storage.aiLimits,
        transaction: storage.transaction.bind(storage),
        [missing]: undefined,
      }
      // Model a JavaScript caller whose storage violates the required internal contract.
      expect(() => recorder(incomplete as ModelCallAccountingStorage)).toThrow(
        "AI model-call accounting requires storage.aiUsage, storage.aiCosts, and storage.aiLimits."
      )
    }
  )

  // Reproduce: record `this.now()` as is in onModelCallEnd; both calls then end at the same
  // instant, and the latest call is the one whose id sorts last, the first here.
  test("records each call after the one before it, so the latest is the one that ended last", async () => {
    const storage = await seededStorage()
    const ids = ["ai_usage_b", "ai_usage_a"]
    const usage = recorder(storage, { now: () => occurredAt, generateId: () => ids.shift()! })

    await usage.onModelCallEnd({ ...callEndEvent(), callId: "first" })
    await usage.onModelCallEnd({ ...callEndEvent(), callId: "second" })

    const latest = await storage.aiUsage.getLatestForExecution({
      projectId: "project_1",
      executionId,
    })
    expect(latest?.callId).toBe("second")
    expect(latest?.occurredAt.getTime()).toBe(occurredAt.getTime() + 1)
  })

  test("invalid estimates cannot discard usage or inline provider costs", async () => {
    // Removal proof: bypass validatedEstimate in model-call-accounting; the first append rejects.
    const estimates = [
      {
        status: "rated" as const,
        money: { currency: "USD" as const, amountNanos: "2" },
        components: [],
      },
      rateModelCall({
        usage: { inputTokens: 1, outputTokens: 1 },
        rateCard: { currency: "USD", input: "1", output: "1" },
      }),
    ]
    for (const { reported, estimate } of estimates.flatMap((estimate) =>
      [true, false].map((reported) => ({ reported, estimate }))
    )) {
      const storage = await seededStorage()
      const event = callEndEvent()
      await recorder(storage, { now: () => occurredAt }).onModelCallEnd({
        ...event,
        cost: reported ? event.cost : estimate,
        ...(reported ? { estimate } : {}),
      })
      const page = await storage.aiCosts.listModelCalls({
        projectId: "project_1",
        from: new Date("2026-07-01"),
        to: new Date("2026-07-02"),
      })
      expect(page.total).toBe(1)
      expect(page.items[0]?.usage.usage.totalTokens).toBe(20)
      expect(page.items[0]?.cost).toMatchObject(
        reported
          ? {
              status: "rated",
              money: { amountNanos: "42000" },
              estimate: { status: "unpriceable" },
            }
          : { status: "unpriceable" }
      )
    }
  })
  test("sanitizes optional estimates before it records the call", async () => {
    // Removal proof: build the accounting input without normalizeModelCallAccounting in the
    // recorder; the estimate it records is the inconsistent one it was given.
    let recorded: ModelCallAccountingInput | undefined
    const usage = recorder(await seededStorage(), {
      recordAccounting: async (input) => {
        recorded = input
      },
    })
    const event = callEndEvent()
    await usage.onModelCallEnd({
      ...event,
      estimate: { status: "rated", money: { currency: "USD", amountNanos: "2" }, components: [] },
    })
    expect(recorded?.estimate).toMatchObject({ status: "unpriceable" })
    expect(recorded?.cost).toEqual(event.cost)
    expect(recorded?.usage.usage.inputTokens).toBe(12)
  })
  test("waits about a minute on a storage that keeps failing before it gives a call up", async () => {
    // Removal proof: go back to retries at 50, 200 and 600 ms; a database failover of a few
    // seconds loses a call its provider already billed.
    const delays: number[] = []
    const usage = recorder(new InMemoryStorage(), {
      sleep: async (ms) => {
        delays.push(ms)
      },
      recordAccounting: async () => {
        throw new Error("temporary storage failure")
      },
    })

    const failed = await usage.onModelCallEnd(callEndEvent()).catch((error) => error)

    expect(failed).toBeInstanceOf(ModelUsageRecordingError)
    const waited = delays.reduce((total, delay) => total + delay, 0)
    expect(waited).toBeGreaterThanOrEqual(60_000)
    expect(waited).toBeLessThan(90_000)
  })

  test("retries and records one complete provider call with stable identity", async () => {
    // Removal proof: omit providerIds in the recorder's usage input.
    const inputs: ModelCallAccountingInput[] = []
    const delays: number[] = []
    let attempts = 0
    const usage = recorder(new InMemoryStorage(), {
      generateId: () => "usage_1",
      now: () => occurredAt,
      retryDelaysMs: [10, 20],
      sleep: async (ms) => {
        delays.push(ms)
      },
      recordAccounting: async (input) => {
        attempts += 1
        inputs.push(structuredClone(input))
        if (attempts < 3) throw new Error("temporary storage failure")
      },
    })

    await usage.onModelCallEnd(callEndEvent())

    expect(attempts).toBe(3)
    expect(delays).toEqual([10, 20])
    expect(inputs).toHaveLength(3)
    expect(inputs[0]).toEqual({
      usage: {
        id: "usage_1",
        projectId: "project_1",
        executionId,
        attempt: 2,
        callId: "call_1",
        requesterGroupIds: ["support", "engineering"],
        providerId: "gateway",
        requestedModelId: "openai/gpt-5",
        requestedReasoning: "high",
        responseModelId: "openai/gpt-5-2026-08-01",
        responseId: "response_1",
        providerIds: { generationId: "gen_1", requestId: "req_1" },
        usage: {
          inputTokens: 12,
          outputTokens: 8,
          uncachedInputTokens: 9,
          cacheReadInputTokens: 3,
          cacheWriteInputTokens: 1,
          textOutputTokens: 6,
          reasoningOutputTokens: 2,
        },
        rawUsage: { input_tokens: 12, output_tokens: 8, provider_meter: 4 },
        occurredAt,
      },
      cost: {
        status: "reported",
        money: { currency: "USD", amountNanos: "42000" },
        providerId: "gateway",
      },
      route: { providerId: "openai", modelId: "openai/gpt-5-2026-08-01" },
      ratedAt: occurredAt,
    })
    expect(inputs[1]).toEqual(inputs[0])
    expect(inputs[2]).toEqual(inputs[0])
    expect(() => usage.assertHealthy()).not.toThrow()
  })

  test("deduplicates a repeated callback without duplicating usage or valuation", async () => {
    const storage = await seededStorage()
    let nextId = 0
    // A request execution needs only accounting stores, not an agent/auth/run store.
    const accounting: ModelCallAccountingStorage = {
      aiUsage: storage.aiUsage,
      aiCosts: storage.aiCosts,
      aiLimits: storage.aiLimits,
      transaction: storage.transaction.bind(storage),
    }
    const usage = recorder(accounting, {
      generateId: () => `usage_${++nextId}`,
      now: () => occurredAt,
    })

    const event = callEndEvent()
    await usage.onModelCallEnd(event)
    await usage.onModelCallEnd(event)

    expect(nextId).toBe(2)
    await expect(
      storage.aiUsage.summarizeExecution({ projectId: "project_1", executionId })
    ).resolves.toMatchObject({
      modelCallCount: 1,
      usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
    })
    await expect(
      storage.aiCosts.listModelCalls({
        projectId: "project_1",
        from: new Date("2026-07-01T00:00:00.000Z"),
        to: new Date("2026-07-02T00:00:00.000Z"),
      })
    ).resolves.toMatchObject({
      items: [
        {
          cost: {
            status: "rated",
            money: { currency: "USD", amountNanos: "42000" },
            priceSource: { sourceId: "provider-reported" },
          },
        },
      ],
    })
  })

  test("preserves missing usage without inventing zeroes", async () => {
    const inputs: ModelCallAccountingInput[] = []
    const usage = recorder(new InMemoryStorage(), {
      generateId: () => "usage_missing",
      now: () => occurredAt,
      recordAccounting: async (input) => {
        inputs.push(structuredClone(input))
      },
    })

    await usage.onModelCallEnd({
      ...callEndEvent(),
      usage: { inputTokens: undefined, outputTokens: undefined, raw: undefined },
    })

    expect(inputs[0]?.usage.usage).toEqual({})
    expect(inputs[0]?.usage.rawUsage).toBeUndefined()
  })

  // Removal proof: retry every failure in onModelCallEnd, without isPermanentAccountingError; the
  // invalid append is tried three times.
  test.each([
    {
      name: "fails a call storage keeps refusing, after its retries",
      accountingError: () => new Error("storage unavailable"),
      accountingAttempts: 3,
    },
    {
      name: "fails a permanently invalid append without retrying it",
      accountingError: () => new AiUsageStorageError("missing_execution", "missing execution"),
      accountingAttempts: 1,
    },
  ])("$name, then blocks the next model step", async (row) => {
    let accountingAttempts = 0
    const accountingError = row.accountingError()
    const usage = recorder(new InMemoryStorage(), {
      retryDelaysMs: [10, 20],
      sleep: async () => undefined,
      recordAccounting: async () => {
        accountingAttempts += 1
        throw accountingError
      },
    })

    const failure = await usage.onModelCallEnd(callEndEvent()).catch((error: unknown) => error)

    expect(accountingAttempts).toBe(row.accountingAttempts)
    expect(failure).toBeInstanceOf(ModelUsageRecordingError)
    expect(failure).toMatchObject({ executionId, callId: "call_1", cause: accountingError })
    expect(() => usage.assertHealthy()).toThrow(ModelUsageRecordingError)
  })

  test.each([false, true])(
    "accounts for in-flight calls after another call fails (second fails too: %s)",
    async (secondFails) => {
      // Removal proof: restore the early recordingError throw in onModelCallEnd.
      // Also fails if a later error overwrites the execution's first accounting failure.
      const storage = await seededStorage()
      const attempts: string[] = []
      const usage = recorder(storage, {
        now: () => occurredAt,
        retryDelaysMs: [],
        recordAccounting: async (input) => {
          attempts.push(input.usage.callId)
          if (input.usage.callId === "first" || secondFails) {
            throw new Error("storage unavailable")
          }
          await recordAiModelCallAccounting({ storage, ...input })
        },
      })
      let providerCalls = 0
      const model = usage.wrapModel({
        providerId: "gateway",
        modelId: "openai/gpt-5",
        definition: {
          kind: "language",
          providerId: "gateway",
          modelId: "openai/gpt-5",
          capabilities: {},
        },
        async stream() {
          providerCalls += 1
          return { events: (async function* () {})() }
        },
      })
      const start = (callId: string) =>
        model.stream({
          callId,
          messages: [],
          tools: [],
          signal: new AbortController().signal,
        })
      // Both requests have reached the provider before either completes.
      await Promise.all([start("first"), start("second")])
      await expect(
        usage.onModelCallEnd({ ...callEndEvent(), callId: "first" })
      ).rejects.toMatchObject({ name: "ModelUsageRecordingError", callId: "first" })

      const second = usage.onModelCallEnd({ ...callEndEvent(), callId: "second" })
      if (secondFails) {
        await expect(second).rejects.toMatchObject({
          name: "ModelUsageRecordingError",
          callId: "second",
        })
      } else {
        await second
        await expect(
          storage.aiUsage.summarizeExecution({ projectId: "project_1", executionId })
        ).resolves.toMatchObject({ modelCallCount: 1 })
      }
      expect(attempts).toEqual(["first", "second"])
      await expect(start("third")).rejects.toMatchObject({ callId: "first" })
      expect(providerCalls).toBe(2)
    }
  )

  test("retains failures raised while constructing the accounting record", async () => {
    let records = 0
    const usage = recorder(new InMemoryStorage(), {
      generateId: () => {
        throw new Error("ID generation unavailable")
      },
      recordAccounting: async () => {
        records += 1
      },
    })

    await expect(usage.onModelCallEnd(callEndEvent())).rejects.toBeInstanceOf(
      ModelUsageRecordingError
    )
    expect(records).toBe(0)
    expect(() => usage.assertHealthy()).toThrow(ModelUsageRecordingError)
  })
})

describe("a model the recorder wraps", () => {
  const model = (events: () => AsyncIterable<LanguageModelStreamEvent>): LanguageModel => ({
    providerId: "gateway",
    modelId: "openai/gpt-5",
    definition: defineLanguageModel({
      kind: "language",
      providerId: "gateway",
      modelId: "openai/gpt-5",
      capabilities: {},
    }),
    async stream() {
      return { events: events() }
    },
  })
  const request = {
    callId: "call_1",
    messages: [],
    tools: [],
    signal: new AbortController().signal,
  }
  const finished: LanguageModelStreamEvent = {
    type: "finish",
    finishReason: "stop",
    usage: { inputTokens: 12, outputTokens: 8 },
  }
  const recordedCalls = async (storage: InMemoryStorage) =>
    (await storage.aiUsage.summarizeExecution({ projectId: "project_1", executionId }))
      .modelCallCount

  // Removal proof: return the provider's stream from wrapModel unread, as before the call recorded
  // itself; a reader that never reports the call leaves it unrecorded.
  test("records its call before the finish reaches the reader, whoever reads it", async () => {
    const storage = await seededStorage()
    const wrapped = recorder(storage).wrapModel(
      model(async function* () {
        yield { type: "stream-start" }
        yield finished
      })
    )

    const recordedAtFinish: number[] = []
    for await (const event of (await wrapped.stream(request)).events) {
      if (event.type === "finish") recordedAtFinish.push(await recordedCalls(storage))
    }

    expect(recordedAtFinish).toEqual([1])
    expect(
      await storage.aiUsage.summarizeExecution({ projectId: "project_1", executionId })
    ).toMatchObject({ modelCallCount: 1, usage: { inputTokens: 12, outputTokens: 8 } })
  })

  // Removal proof: drop the `finally` in reportModelCalls; the abandoned call is never recorded.
  test("records a call its reader abandons, or its provider fails, with its usage unknown", async () => {
    for (const end of ["abandoned", "failed"] as const) {
      const storage = await seededStorage()
      const wrapped = recorder(storage).wrapModel(
        model(async function* () {
          yield { type: "stream-start" }
          if (end === "failed") throw new Error("connection lost")
          yield finished
        })
      )

      const read = (async () => {
        for await (const event of (await wrapped.stream(request)).events) {
          if (event.type === "stream-start" && end === "abandoned") break
        }
      })()
      await read.catch(() => {})

      const summary = await storage.aiUsage.summarizeExecution({
        projectId: "project_1",
        executionId,
      })
      expect(summary.modelCallCount).toBe(1)
      expect(summary.usage.inputTokens).toBeUndefined()
    }
  })

  // Removal proof: record the call after yielding its finish; the reader finishes the call while
  // its record failed, and the failure surfaces only at the next call's admission.
  test("fails its call when the record cannot be written", async () => {
    const storage = await seededStorage()
    const wrapped = recorder(storage, {
      retryDelaysMs: [],
      recordAccounting: async () => {
        throw new Error("storage unavailable")
      },
    }).wrapModel(
      model(async function* () {
        yield { type: "stream-start" }
        yield finished
      })
    )

    const seen: string[] = []
    const failure = await (async () => {
      for await (const event of (await wrapped.stream(request)).events) seen.push(event.type)
    })().catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(ModelUsageRecordingError)
    expect(seen).toEqual(["stream-start"])
  })
})
