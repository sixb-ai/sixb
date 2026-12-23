import { randomUUID } from "node:crypto"
import type { FileRef } from "../../blob-storage/types"
import {
  type AiLimitQuantity,
  AiUsageStorageError,
  type ReadonlyJsonObject,
  type RecordAiModelCallInput,
} from "../../storage"
import type { ModelCallEndEvent, ModelUsage } from "../events"
import { reportModelCalls } from "../language-call"
import type { LanguageModel } from "../language-model"
import { estimateModelCall } from "../pricing"
import { ModelUsageRecordingError } from "./errors"
import { failedCallMetadata } from "./failed-call"
import {
  isPermanentAccountingError,
  normalizeModelCallAccounting,
  recordAiModelCallAccounting,
  requireAccountingCapabilities,
} from "./model-call-accounting"
import {
  type AiModelCallAdmissionRequest,
  estimateAiModelCallInputTokens,
  estimatedAiModelCallTotalTokens,
  reservedOutputTokens,
} from "./model-call-admission"
import { type AiModelCallLimitController, reservationEstimates } from "./model-call-limits"
import type { ModelCallAccountingInput, ModelCallAccountingStorage } from "./types"
import { aiModelCallUsageFromModel } from "./usage"

/**
 * How long a call's record waits on storage, about a minute in all: the provider already billed the
 * call, so a database that fails over or restarts meanwhile must not lose it from usage and costs.
 * The execution fails the same way whether the record waits or not; only the record is at stake.
 */
const STORAGE_RETRY_DELAYS_MS = [50, 200, 600, 1_500, 3_000, 6_000, 12_000, 18_000, 20_000] as const

export interface AiModelCallRecorderInput {
  readonly storage: ModelCallAccountingStorage
  readonly projectId: string
  readonly executionId: string
  readonly attempt: number
  readonly requesterGroupIds: readonly string[]
  readonly limits: AiModelCallLimitController
}

interface AiModelCallRecorderInternals {
  readonly generateId?: () => string
  readonly now?: () => Date
  readonly retryDelaysMs?: readonly number[]
  readonly sleep?: (ms: number) => Promise<void>
  readonly recordAccounting?: (input: ModelCallAccountingInput) => Promise<void>
}

/** Admit every model call against the execution's limits, and record each before it is over. */
export class AiModelCallRecorder {
  private readonly generateId: () => string
  private readonly now: () => Date
  private readonly retryDelaysMs: readonly number[]
  private readonly sleep: (ms: number) => Promise<void>
  private readonly recordAccounting: (input: ModelCallAccountingInput) => Promise<void>
  /** Each call that reserved budget, with the request it was admitted for unless it was resumed. */
  private readonly reservations = new Map<string, AiModelCallAdmissionRequest | undefined>()
  private admissionError: unknown
  private recordingError: ModelUsageRecordingError | undefined
  /** When the last call it recorded ended, in milliseconds. */
  private lastOccurredAt = Number.NEGATIVE_INFINITY

  constructor(
    private readonly input: AiModelCallRecorderInput,
    internals: AiModelCallRecorderInternals = {}
  ) {
    requireAccountingCapabilities(input.storage)
    this.generateId = internals.generateId ?? (() => `ai_usage_${randomUUID()}`)
    this.now = internals.now ?? (() => new Date())
    this.retryDelaysMs = internals.retryDelaysMs ?? STORAGE_RETRY_DELAYS_MS
    this.sleep = internals.sleep ?? sleep
    this.recordAccounting =
      internals.recordAccounting ??
      (async (recovery) => {
        await recordAiModelCallAccounting({ storage: this.input.storage, ...recovery })
      })
  }

  /** The execution every call this recorder admits is attributed to. */
  get executionId(): string {
    return this.input.executionId
  }

  /** The execution attempt every call this recorder admits is attributed to. */
  get attempt(): number {
    return this.input.attempt
  }

  /**
   * Wrap the resolved model so every call it makes is admitted against the execution's limits and
   * records itself: the wrapper reads the stream it hands on, and records the call when it finishes,
   * before its `finish` event reaches the reader, or when it ends otherwise, its usage unknown. Who
   * reads the stream never reports what the call used.
   */
  wrapModel(model: LanguageModel): LanguageModel {
    const recorded = reportModelCalls(model, this.onModelCallEnd)
    // Its settings carried over, which whoever calls the model reads.
    return {
      ...recorded,
      stream: async (request) => {
        this.assertHealthy()
        const inputTokens = estimateAiModelCallInputTokens({
          prompt: request.messages,
          tools: request.tools,
          responseFormat: request.responseFormat,
        })
        const outputTokenAllowance = reservedOutputTokens(request.maxOutputTokens)
        await this.admitCall({
          callId: request.callId,
          providerId: model.providerId,
          modelId: model.modelId,
          costEstimator: model.costEstimator,
          inputTokens,
          outputTokenAllowance,
          estimatedTotalTokens: estimatedAiModelCallTotalTokens(inputTokens, outputTokenAllowance),
        })
        try {
          return await recorded.stream(request)
        } catch (error) {
          const { usage, reportedCost } = failedCallMetadata(error)
          if (usage && reportedCost) {
            // Refused: recorded as costing nothing, which releases what it reserved.
            await this.onModelCallEnd({
              callId: request.callId,
              modelKind: "language",
              providerId: model.providerId,
              modelId: model.modelId,
              responseId: `${request.callId}:response`,
              usage,
              cost: { status: "reported", ...reportedCost },
              ...(request.reasoning === undefined ? {} : { requestedReasoning: request.reasoning }),
            })
          } else {
            await this.markCallUnknown(request.callId)
          }
          throw error
        }
      },
    }
  }

  /** Admit one provider attempt, independently of its language or embedding protocol. */
  async admitCall(call: AiModelCallAdmissionRequest): Promise<void> {
    this.assertHealthy()
    try {
      const decision = await this.input.limits.beforeModelCall({
        ...call,
        projectId: this.input.projectId,
        executionId: this.input.executionId,
        attempt: this.input.attempt,
        requesterGroupIds: this.input.requesterGroupIds,
      })
      if (decision.reservation === "active") this.reservations.set(call.callId, call)
    } catch (error) {
      // Execution boundaries must retain the original coded admission failure.
      this.admissionError = error
      throw error
    }
  }

  /** Whether admitting this call reserved budget that recording it must reconcile. */
  hasReservation(callId: string): boolean {
    return this.reservations.has(callId)
  }

  /**
   * Take over a call an earlier request of this execution attempt admitted, such as a video the
   * provider kept rendering after that request ended, so that recording its end reconciles the
   * budget it reserved.
   */
  resumeCall(callId: string, reserved: boolean): void {
    if (reserved) this.reservations.set(callId, undefined)
  }

  /** Keep an unresolved reservation when an attempted call's billable outcome is unknown. */
  async markCallUnknown(callId: string): Promise<void> {
    if (!this.reservations.has(callId)) return
    await this.input.limits.markModelCallUnknown({
      projectId: this.input.projectId,
      executionId: this.input.executionId,
      attempt: this.input.attempt,
      callId,
    })
  }

  /**
   * What a language call comes to as it ends, for a limit its usage or price leaves unknown: the
   * tokens its provider counted, else what it was seen to write and its prompt as reserved. A long
   * conversation is mostly read from cache, at a small part of the rate its reservation assumed.
   */
  private endEstimates(event: ModelCallEndEvent): readonly AiLimitQuantity[] | undefined {
    const call = this.reservations.get(event.callId)
    const outputTokens = event.usage.outputTokens ?? event.writtenOutputTokens
    if (event.modelKind !== "language" || call === undefined || outputTokens === undefined) {
      return undefined
    }

    const usage = { ...event.inputUsage, ...event.usage, outputTokens }
    const cost = estimateModelCall(call, {
      usage,
      route: event.route,
      responseModelId: event.responseModelId,
    })
    const inputTokens =
      usage.inputTokens === undefined
        ? call.inputTokens
        : ({ status: "estimated", tokens: usage.inputTokens, method: "providerCount" } as const)

    return reservationEstimates(
      {
        ...call,
        inputTokens,
        outputTokenAllowance: outputTokens,
        estimatedTotalTokens: estimatedAiModelCallTotalTokens(inputTokens, outputTokens),
        ...(cost.status === "rated" ? { reservationCost: cost.money } : {}),
      },
      true
    )
  }

  readonly onModelCallEnd = async (event: ModelCallEndEvent): Promise<void> => {
    // Calls already in flight still need their own accounting after another call fails.
    // Only admission is gated by the execution's sticky failure.
    try {
      // Each call ends after the one recorded before it, by a millisecond at least: the latest
      // call of an execution, which an agent's next turn anchors its estimate on, is the one that
      // ended last, even when two end within the same millisecond.
      const occurredAt = new Date(Math.max(this.now().getTime(), this.lastOccurredAt + 1))
      this.lastOccurredAt = occurredAt.getTime()
      const record: RecordAiModelCallInput = {
        id: this.generateId(),
        projectId: this.input.projectId,
        executionId: this.input.executionId,
        attempt: this.input.attempt,
        callId: event.callId,
        requesterGroupIds: this.input.requesterGroupIds,
        providerId: event.providerId,
        ...(event.providerIds === undefined ? {} : { providerIds: event.providerIds }),
        requestedModelId: event.modelId,
        ...(event.modelKind === undefined ? {} : { modelKind: event.modelKind }),
        ...(event.requestedReasoning === undefined
          ? {}
          : { requestedReasoning: event.requestedReasoning }),
        ...(event.responseModelId === undefined ? {} : { responseModelId: event.responseModelId }),
        responseId: event.responseId,
        usage: aiModelCallUsageFromModel(event.usage),
        ...(event.usage.raw === undefined ? {} : { rawUsage: rawUsage(event.usage) }),
        occurredAt,
      }
      const endEstimates = this.endEstimates(event)
      const accounting = normalizeModelCallAccounting({
        usage: record,
        cost: event.cost,
        ...(event.estimate === undefined ? {} : { estimate: event.estimate }),
        ...(event.route === undefined ? {} : { route: event.route }),
        ratedAt: new Date(occurredAt),
        ...(this.reservations.has(event.callId) ? { reconcileLimitReservation: true } : {}),
        ...(endEstimates === undefined ? {} : { endEstimates }),
      })

      await retryOperation(
        () => this.recordAccounting(accounting),
        this.retryDelaysMs,
        this.sleep,
        (error) => !isPermanentAccountingError(error)
      )
    } catch (error) {
      const recordingError = new ModelUsageRecordingError(this.input.executionId, event.callId, {
        cause: error,
      })
      this.recordingError ??= recordingError
      throw recordingError
    }
  }

  /** Record the files a completed call produced; the call's readers download them through it. */
  async recordFiles(callId: string, files: readonly FileRef[]): Promise<void> {
    try {
      await retryOperation(
        () =>
          this.input.storage.aiUsage.recordModelCallFiles({
            projectId: this.input.projectId,
            executionId: this.input.executionId,
            callId,
            files,
          }),
        this.retryDelaysMs,
        this.sleep,
        (error) => !(error instanceof TypeError || error instanceof AiUsageStorageError)
      )
    } catch (error) {
      throw new Error(
        `[SixbModels] Model call '${callId}' completed, but its files could not be recorded.`,
        { cause: error }
      )
    }
  }

  assertHealthy(): void {
    if (this.admissionError !== undefined) throw this.admissionError
    if (this.recordingError) throw this.recordingError
  }
}

function rawUsage(usage: ModelUsage): ReadonlyJsonObject {
  return structuredClone(usage.raw ?? {})
}

async function retryOperation<TResult>(
  operation: () => Promise<TResult>,
  retryDelaysMs: readonly number[],
  wait: (ms: number) => Promise<void>,
  shouldRetry: (error: unknown) => boolean
): Promise<TResult> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      if (!shouldRetry(error)) throw error
      const delay = retryDelaysMs[attempt]
      if (delay === undefined) throw error
      await wait(delay)
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
