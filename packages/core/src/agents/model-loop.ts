import { randomUUID } from "node:crypto"
import {
  assertJsonObject,
  assertJsonValue,
  isJsonValue,
  isPlainRecord,
  type JsonValue,
} from "../json"
import { ModelProviderError, ModelStreamError, StructuredOutputError } from "../models/errors"
import type {
  LanguageModelStreamEvent,
  ModelFinishReason,
  ModelStep,
  ModelUiChunk,
  ModelUsage,
} from "../models/events"
import { ModelUsageRecordingError } from "../models/execution/errors"
import { LanguageModelCallMeter } from "../models/language-call"
import type {
  LanguageModel,
  ModelCaching,
  ModelReasoning,
  ModelToolSpecification,
} from "../models/language-model"
import type {
  ModelAssistantPart,
  ModelMessage,
  ModelProviderStatePart,
  ModelTextPart,
  ModelToolCallPart,
  ModelToolOutput,
  ModelToolResultPart,
  ProviderData,
} from "../models/messages"
import type { ModelCallCost, ModelReportedCost } from "../models/pricing"
import type { ModelOutput, ModelTool } from "../models/tools"
import { waitUnlessAborted } from "../shared/backoff"
import { AgentToolPublicError } from "./errors"
import { MODEL_CALL_RETRY, modelCallInterrupted, modelCallRetryDelay } from "./model-call-retry"
import { withBilledReasoning } from "./replayed-reasoning"
import { coerceToolInput } from "./tool-input-coercion"

const MAX_PROVIDER_DATA_BYTES = 256 * 1024
interface ModelLoopOptions {
  readonly model: LanguageModel
  readonly messages: readonly ModelMessage[]
  readonly tools?: readonly ModelTool[]
  readonly reasoning?: ModelReasoning
  readonly maxOutputTokens?: number
  readonly caching?: ModelCaching
  /** At most this many provider calls. Without it, the loop runs until the model answers. */
  readonly maxSteps?: number
  /** Direct generation cannot execute or synthesize local tool results. */
  readonly rejectLocalToolCalls?: boolean
  readonly signal: AbortSignal
  readonly prepareStep?: (
    input: PrepareModelStepInput
  ) => PrepareModelStepResult | undefined | Promise<PrepareModelStepResult | undefined>
  /**
   * Asked when a provider call fails before its step completes, or answers cut short by the
   * model's context window, with what it failed with. Messages it returns replace the call's
   * request, and the call is made again with them, once: a second failure of the same step, or no
   * messages, fails the loop with its error, and an answer the window cut ends it as one the
   * output limit cut short.
   */
  readonly recoverStep?: (
    input: RecoverModelStepInput
  ) => PrepareModelStepResult | undefined | Promise<PrepareModelStepResult | undefined>
  readonly onEvent?: (event: ModelUiChunk) => void | Promise<void>
  /**
   * Told before a step runs its local tools, with the step so far, unless every one of them only
   * reads: what they do may outlast a loop that never learns they did it.
   */
  readonly onToolCalls?: (step: ModelStep, stepIndex: number) => void | Promise<void>
  readonly onStepEnd?: (step: ModelStep, stepIndex: number) => void | Promise<void>
  /**
   * Asked after each step that ran local tools, once `onStepEnd` settled: `true` ends the loop
   * there, before the next provider call. Its tool results are the last thing the loop produced.
   */
  readonly pauseAfterStep?: (step: ModelStep) => boolean | Promise<boolean>
  /**
   * Asked when the model answers without local tools and a step is left, once `onStepEnd` settled,
   * with that step's index. Messages it returns follow that answer in one more step, instead of the
   * loop ending on it.
   */
  readonly beforeComplete?: (
    step: ModelStep,
    stepIndex: number
  ) => readonly ModelMessage[] | undefined | Promise<readonly ModelMessage[] | undefined>
  readonly generateCallId?: () => string
}

/** Non-text output requires a validator; unvalidated text can only inhabit types accepting string. */
export type RunModelLoopInput<TOutput = string> = ModelLoopOptions &
  (
    | { readonly output: ModelOutput<TOutput> }
    | (string extends TOutput ? { readonly output?: undefined } : never)
  )

export interface PrepareModelStepInput {
  readonly stepIndex: number
  readonly messages: readonly ModelMessage[]
  /** The steps the loop completed before this one, the provider's usage of each included. */
  readonly steps: readonly ModelStep[]
  readonly model: LanguageModel
  readonly signal: AbortSignal
}

export interface RecoverModelStepInput extends PrepareModelStepInput {
  /** What the call failed with. */
  readonly error: unknown
  /** What the provider counted for the call, when it finished before it failed. */
  readonly usage?: ModelUsage
}

export interface PrepareModelStepResult {
  /** Replacement history retained for this request and subsequent steps. */
  readonly messages?: readonly ModelMessage[]
  /** The most this request may write, when less than the loop's: what its input leaves room for. */
  readonly maxOutputTokens?: number
}

export type ModelLoopResult<TOutput = string> =
  | {
      readonly status: "completed"
      readonly output: TOutput
      readonly steps: readonly ModelStep[]
      readonly finishReason: ModelFinishReason
      /** The loop stopped at `maxSteps` after a step that ran tools, before the model answered. */
      readonly stepLimitReached?: true
    }
  | {
      readonly status: "aborted"
      readonly steps: readonly ModelStep[]
      readonly partialContent: readonly ModelAssistantPart[]
    }

/** What a loop given `pauseAfterStep` returns: it may also stop after a step that ran tools. */
export type PausableModelLoopResult<TOutput = string> =
  | ModelLoopResult<TOutput>
  /** `pauseAfterStep` stopped the loop after the last of these steps. */
  | {
      readonly status: "paused"
      readonly steps: readonly ModelStep[]
    }

interface CompletedResponse {
  readonly providerIds?: import("../models/events").ModelProviderIds
  readonly content: readonly ModelAssistantPart[]
  readonly toolCalls: readonly ParsedToolCall[]
  readonly finishReason: ModelFinishReason
  readonly rawFinishReason?: string
  readonly contextWindowExceeded?: boolean
  readonly usage: ModelUsage
  readonly responseId?: string
  readonly responseModelId?: string
  readonly projectionError?: Error
  readonly reportedCost?: ModelReportedCost
  readonly route?: import("../models/events").ModelRoute
}

interface ParsedToolCall {
  readonly part: ModelToolCallPart
  readonly inputError?: Error
}

/**
 * Run a provider-neutral, streaming model/tool loop.
 *
 * One step is one provider call, made again as a new call when it is interrupted (see
 * {@link MODEL_CALL_RETRY}) or `recoverStep` asks it again. Lifecycle and stream callbacks are
 * awaited so the caller controls backpressure and can fail closed before another billable call
 * starts.
 * Completed steps and partial content contain validated JSON payloads and normalized provider
 * metadata. Trace adapters may project these results directly; storage owns write validation.
 */
export function runModelLoop<TOutput = string>(
  input: RunModelLoopInput<TOutput> & Required<Pick<ModelLoopOptions, "pauseAfterStep">>
): Promise<PausableModelLoopResult<TOutput>>
export function runModelLoop<TOutput = string>(
  input: RunModelLoopInput<TOutput>
): Promise<ModelLoopResult<TOutput>>
export async function runModelLoop(
  input: RunModelLoopInput<unknown>
): Promise<PausableModelLoopResult<unknown>> {
  assertLoopInput(input)
  const tools = indexTools(input.tools ?? [])
  const toolSpecifications = [...tools.values()].map<ModelToolSpecification>((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.strict ? { strict: true } : {}),
  }))
  let messages: readonly ModelMessage[] = [...input.messages]
  const steps: ModelStep[] = []
  const generateCallId = input.generateCallId ?? (() => `model_call_${randomUUID()}`)
  const callIds = new Set<string>()
  const maxSteps = input.maxSteps ?? Number.POSITIVE_INFINITY

  for (let stepIndex = 0; stepIndex < maxSteps; stepIndex += 1) {
    if (input.signal.aborted) {
      return { status: "aborted", steps, partialContent: [] }
    }
    await input.onEvent?.({ type: "start-step" })

    let requestMessages: readonly ModelMessage[]
    let requestMaxOutputTokens: number | undefined
    try {
      const prepared = await input.prepareStep?.({
        stepIndex,
        messages,
        steps,
        model: input.model,
        signal: input.signal,
      })
      requestMessages = prepared?.messages ?? messages
      requestMaxOutputTokens = prepared?.maxOutputTokens
    } catch (error) {
      if (!input.signal.aborted && !isAbortError(error)) throw error
      return { status: "aborted", steps, partialContent: [] }
    }
    if (input.signal.aborted) {
      return { status: "aborted", steps, partialContent: [] }
    }

    let callId: string
    let cost: ModelCallCost
    let completed: CompletedResponse
    let recoveryAsked = false
    let retries = 0
    for (;;) {
      callId = generateCallId()
      if (!callId || callIds.has(callId)) {
        throw new ModelStreamError(`[SixbModels] Model call IDs must be nonempty and unique.`)
      }
      callIds.add(callId)
      const accumulator = new StreamAccumulator(input.onEvent)
      const call = await callModel(input, {
        callId,
        messages: requestMessages,
        tools: toolSpecifications,
        accumulator,
        ...(requestMaxOutputTokens === undefined
          ? {}
          : { maxOutputTokens: requestMaxOutputTokens }),
      })
      cost = call.cost
      if (call.aborted) {
        return { status: "aborted", steps, partialContent: accumulator.partialContent() }
      }

      // A call interrupted before it answered or while it streamed (its connection lost, its
      // provider overloaded or failing) is made again as a new call, admitted and recorded on its
      // own: the interrupted one may have been billed, so it stays recorded with its usage
      // unknown. Nothing it streamed was acted on, and its reader drops it.
      if (call.failure?.interrupted && retries < MODEL_CALL_RETRY.retries) {
        const delayMs = modelCallRetryDelay(retries)
        retries += 1
        console.warn(
          `[SixbModels] Model call '${callId}' was interrupted; asking again in ${delayMs} ms.`,
          call.failure.error
        )
        if (accumulator.streamed) await input.onEvent?.({ type: "start-step", retry: true })

        await waitUnlessAborted(delayMs, input.signal)
        if (input.signal.aborted) return { status: "aborted", steps, partialContent: [] }
        continue
      }

      // A stream that failed after its finish is still read whole first: a malformed one fails
      // as such.
      const finished =
        call.failure && !accumulator.isFinished() ? undefined : accumulator.complete()

      // A call that failed before its step completed, or whose answer the context window cut
      // short, may be asked again, once, with a request the caller makes of it. Without one, a
      // failure fails the loop, and the answer ends it as one the output limit cut short.
      const failure =
        call.failure ??
        (finished?.finishReason === "length" && finished.contextWindowExceeded
          ? {
              error: new ModelProviderError(
                "[SixbModels] The answer filled the model's context window.",
                input.model.providerId,
                input.model.modelId,
                { reason: "context-window-exceeded" }
              ),
            }
          : undefined)
      if (failure && !recoveryAsked && input.recoverStep) {
        recoveryAsked = true
        let recovered: PrepareModelStepResult | undefined
        try {
          recovered = await input.recoverStep({
            stepIndex,
            messages: requestMessages,
            steps,
            model: input.model,
            signal: input.signal,
            error: failure.error,
            ...(finished ? { usage: finished.usage } : {}),
          })
        } catch (error) {
          if (!input.signal.aborted && !isAbortError(error)) throw error
          return { status: "aborted", steps, partialContent: [] }
        }
        if (input.signal.aborted) return { status: "aborted", steps, partialContent: [] }

        if (recovered?.messages) {
          requestMessages = recovered.messages
          requestMaxOutputTokens = recovered.maxOutputTokens
          // What the call streamed is not the step's: its reader drops it.
          if (accumulator.streamed) await input.onEvent?.({ type: "start-step", retry: true })
          continue
        }
      }
      if (call.failure) throw call.failure.error

      completed = finished!
      break
    }
    const responseId = completed.responseId ?? `${callId}:response`
    if (completed.projectionError) throw completed.projectionError
    if (input.signal.aborted) {
      return { status: "aborted", steps, partialContent: completed.content }
    }

    // Closed tool arguments are not proof of a successful response. In particular,
    // providers can close valid JSON before reporting truncation or content filtering.
    // A response cut short by the output limit still ends the loop with what it produced:
    // its local tool calls are dropped, never executed. Other unsuccessful finishes fail.
    const response =
      completed.finishReason === "length" ? withoutLocalToolCalls(completed) : completed
    const localCalls = response.toolCalls.filter((call) => call.part.providerExecuted !== true)
    if (localCalls.length > 0 && !["stop", "tool-calls", "pause"].includes(response.finishReason)) {
      throw new ModelStreamError(
        `[SixbModels] Cannot execute local tools after '${response.finishReason}'.`
      )
    }
    if (
      input.rejectLocalToolCalls &&
      (localCalls.length > 0 || response.finishReason === "tool-calls")
    ) {
      throw new ModelStreamError("[SixbModels] Direct generation cannot continue local tool calls.")
    }
    if (response.finishReason === "pause" && localCalls.length === 0) {
      const step = modelStep(response, responseId, response.content, cost)
      steps.push(step)
      await input.onStepEnd?.(step, stepIndex)
      messages = [...requestMessages, { role: "assistant", content: response.content }]
      if (stepIndex + 1 === maxSteps) {
        throw new ModelStreamError(
          "[SixbModels] Model reached the step limit while a provider continuation was pending."
        )
      }
      continue
    }
    if (localCalls.length === 0) {
      const step = modelStep(response, responseId, response.content, cost)
      steps.push(step)
      await input.onStepEnd?.(step, stepIndex)

      // An answer cut short by the output limit ends the loop as it is.
      const canContinue = response.finishReason !== "length" && stepIndex + 1 < maxSteps
      let followUp: readonly ModelMessage[] | undefined
      try {
        followUp = canContinue ? await input.beforeComplete?.(step, stepIndex) : undefined
      } catch (error) {
        if (!input.signal.aborted && !isAbortError(error)) throw error
        return { status: "aborted", steps, partialContent: [] }
      }
      if (followUp?.length) {
        messages = [
          ...requestMessages,
          { role: "assistant", content: response.content },
          ...followUp,
        ]
        continue
      }

      if (input.output) {
        const text = responseText(response)
        if (response.finishReason !== "stop") {
          throw new StructuredOutputError(
            `[SixbModels] Structured output did not complete successfully (${response.finishReason}).`,
            structuredOutputErrorContext(input, response, responseId, cost, text)
          )
        }
        let raw: unknown
        try {
          raw = JSON.parse(text)
        } catch (error) {
          throw new StructuredOutputError("[SixbModels] Model did not produce valid JSON output.", {
            cause: error,
            ...structuredOutputErrorContext(input, response, responseId, cost, text),
          })
        }
        try {
          return {
            status: "completed",
            output: input.output.validate(raw),
            steps,
            finishReason: response.finishReason,
          }
        } catch (error) {
          throw new StructuredOutputError("[SixbModels] Structured output validation failed.", {
            cause: error,
            ...structuredOutputErrorContext(input, response, responseId, cost, text),
          })
        }
      }
      const output = responseText(response)
      return { status: "completed", output, steps, finishReason: response.finishReason }
    }

    const readsOnly = (call: ParsedToolCall) => tools.get(call.part.toolName)?.readOnly === true
    if (!localCalls.every(readsOnly)) {
      await input.onToolCalls?.(modelStep(response, responseId, response.content, cost), stepIndex)
    }
    const toolResults = await executeToolCalls(localCalls, readsOnly, (call) =>
      executeToolCall(call, tools, callId, input.signal, input.onEvent)
    )
    const step = modelStep(response, responseId, [...response.content, ...toolResults], cost)
    steps.push(step)
    await input.onStepEnd?.(step, stepIndex)

    if (input.signal.aborted) {
      return {
        status: "aborted",
        steps,
        partialContent: [],
      }
    }
    if (await input.pauseAfterStep?.(step)) {
      return { status: "paused", steps }
    }

    const assistantContent = response.content.filter(
      (part) => part.type !== "tool-result" || part.providerExecuted === true
    )
    messages = [
      ...requestMessages,
      { role: "assistant", content: assistantContent },
      { role: "tool", content: toolResults },
    ]

    if (stepIndex + 1 === maxSteps) {
      if (input.output) {
        throw new StructuredOutputError(
          "[SixbModels] Model reached the step limit without structured output.",
          structuredOutputErrorContext(input, response, responseId, cost, responseText(response))
        )
      }
      const output = responseText(response)
      return {
        status: "completed",
        output,
        steps,
        finishReason: response.finishReason,
        stepLimitReached: true,
      }
    }
  }

  throw new ModelStreamError("[SixbModels] Model loop exited without a terminal result.")
}

/**
 * One provider call of a step, streamed into its accumulator. A cancel, or an abort error, leaves
 * what arrived partial; any other error is the call's failure, whether it came before the
 * stream's finish or after it, and says whether the call was interrupted.
 */
async function callModel(
  input: RunModelLoopInput<unknown>,
  call: {
    readonly callId: string
    readonly messages: readonly ModelMessage[]
    readonly tools: readonly ModelToolSpecification[]
    readonly accumulator: StreamAccumulator
    /** Its step's own cap, below the loop's. */
    readonly maxOutputTokens?: number
  }
): Promise<{
  readonly cost: ModelCallCost
  readonly aborted: boolean
  readonly failure?: { readonly error: unknown; readonly interrupted: boolean }
}> {
  const { accumulator } = call
  const maxOutputTokens =
    call.maxOutputTokens === undefined
      ? input.maxOutputTokens
      : Math.min(call.maxOutputTokens, input.maxOutputTokens ?? Number.POSITIVE_INFINITY)
  let accepted = false
  let cost: ModelCallCost = { status: "unpriceable", reason: "missing-usage" }
  let failure: { readonly error: unknown; readonly interrupted: boolean } | undefined
  let cancelled = false
  try {
    const stream = await input.model.stream({
      callId: call.callId,
      messages: call.messages,
      tools: call.tools,
      ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      ...(input.caching === undefined ? {} : { caching: input.caching }),
      ...(input.output === undefined
        ? {}
        : {
            responseFormat: {
              type: "json" as const,
              name: input.output.name,
              ...(input.output.description === undefined
                ? {}
                : { description: input.output.description }),
              schema: input.output.schema,
            },
          }),
      // A call the provider leaves silent fails where it is recorded (see reportModelCalls).
      signal: input.signal,
    })
    accepted = true
    for await (const event of stream.events) {
      await accumulator.accept(event)
    }
  } catch (error) {
    // A call that could not be recorded fails the run, even one that was being cancelled.
    if (error instanceof ModelUsageRecordingError) throw error
    if (input.signal.aborted || isAbortError(error)) {
      cancelled = true
    } else {
      const interrupted = !accumulator.readerFailed && modelCallInterrupted(error)
      failure = { error, interrupted }
    }
  } finally {
    // The step's cost, as the model records the call: the model is what records it (see
    // AiModelCallRecorder.wrapModel), never the loop that reads it.
    if (accepted) cost = accumulator.meter.end({ model: input.model, callId: call.callId }).cost
  }

  return {
    cost,
    aborted: (cancelled || input.signal.aborted) && !accumulator.isFinished(),
    ...(failure === undefined ? {} : { failure }),
  }
}

function assertLoopInput(input: RunModelLoopInput<unknown>): void {
  if (
    input.maxOutputTokens !== undefined &&
    (!Number.isSafeInteger(input.maxOutputTokens) || input.maxOutputTokens <= 0)
  ) {
    throw new TypeError("[SixbModels] maxOutputTokens must be a positive safe integer.")
  }
  if (input.maxSteps !== undefined && (!Number.isInteger(input.maxSteps) || input.maxSteps <= 0)) {
    throw new TypeError("[SixbModels] maxSteps must be a positive integer.")
  }
  if (!input.model.providerId.trim() || !input.model.modelId.trim()) {
    throw new TypeError("[SixbModels] Model providerId and modelId must not be empty.")
  }
  if (
    input.model.definition.providerId !== input.model.providerId ||
    input.model.definition.modelId !== input.model.modelId
  ) {
    throw new TypeError(
      `[SixbModels] Model definition for '${input.model.providerId}/${input.model.modelId}' has a different identity.`
    )
  }
  if (input.output) {
    if (!input.output.name.trim()) {
      throw new TypeError("[SixbModels] Structured output names must not be empty.")
    }
    assertJsonObject(input.output.schema, "structured output schema")
  }
}

function indexTools(tools: readonly ModelTool[]): ReadonlyMap<string, ModelTool> {
  const result = new Map<string, ModelTool>()
  for (const tool of tools) {
    if (!tool.name.trim()) throw new TypeError("[SixbModels] Tool names must not be empty.")
    if (result.has(tool.name)) {
      throw new TypeError(`[SixbModels] Duplicate tool name '${tool.name}'.`)
    }
    assertJsonObject(tool.inputSchema, `tool '${tool.name}' input schema`)
    result.set(tool.name, tool)
  }
  return result
}

function withoutLocalToolCalls(response: CompletedResponse): CompletedResponse {
  const dropped = new Set(
    response.toolCalls
      .filter((call) => call.part.providerExecuted !== true)
      .map((call) => call.part.toolCallId)
  )
  if (dropped.size === 0) return response
  return {
    ...response,
    content: response.content.filter(
      (part) => part.type !== "tool-call" || !dropped.has(part.toolCallId)
    ),
    toolCalls: response.toolCalls.filter((call) => !dropped.has(call.part.toolCallId)),
  }
}

function responseText(response: CompletedResponse): string {
  return response.content
    .filter((part): part is ModelTextPart => part.type === "text")
    .map((part) => part.text)
    .join("")
}

function structuredOutputErrorContext(
  input: RunModelLoopInput<unknown>,
  response: CompletedResponse,
  responseId: string,
  cost: ModelCallCost,
  text: string
) {
  return {
    text,
    providerId: input.model.providerId,
    modelId: input.model.modelId,
    responseId,
    ...(response.responseModelId === undefined
      ? {}
      : { responseModelId: response.responseModelId }),
    finishReason: response.finishReason,
    usage: response.usage,
    cost,
  }
}

function modelStep(
  response: CompletedResponse,
  responseId: string,
  content: readonly ModelAssistantPart[],
  cost: import("../models/pricing").ModelCallCost
): ModelStep {
  return {
    content,
    finishReason: response.finishReason,
    ...(response.rawFinishReason === undefined
      ? {}
      : { rawFinishReason: response.rawFinishReason }),
    usage: response.usage,
    responseId,
    ...(response.responseModelId === undefined
      ? {}
      : { responseModelId: response.responseModelId }),
    cost,
    ...(response.route === undefined ? {} : { route: response.route }),
  }
}

/**
 * Run a step's calls in the order the model gave them. Read-only calls run together with the
 * read-only calls next to them; every other call runs alone, once the calls before it have
 * finished. An edit and the test the model runs after it in the same step then see each other.
 */
async function executeToolCalls(
  calls: readonly ParsedToolCall[],
  readOnly: (call: ParsedToolCall) => boolean,
  execute: (call: ParsedToolCall) => Promise<ModelToolResultPart>
): Promise<ModelToolResultPart[]> {
  const results: ModelToolResultPart[] = []
  let reads: ParsedToolCall[] = []
  for (const call of calls) {
    if (readOnly(call)) {
      reads.push(call)
      continue
    }
    results.push(...(await Promise.all(reads.map(execute))))
    reads = []
    results.push(await execute(call))
  }
  results.push(...(await Promise.all(reads.map(execute))))
  return results
}

async function executeToolCall(
  call: ParsedToolCall,
  tools: ReadonlyMap<string, ModelTool>,
  callId: string,
  signal: AbortSignal,
  onEvent: RunModelLoopInput["onEvent"]
): Promise<ModelToolResultPart> {
  const { part } = call
  // A step's calls can run one after another: none starts once the run has stopped.
  if (signal.aborted) {
    const errorText = "The run stopped before this call started."
    await onEvent?.({
      type: "tool-output-error",
      toolCallId: part.toolCallId,
      toolName: part.toolName,
      errorText,
    })
    return toolErrorResult(part, errorText)
  }
  if (call.inputError) {
    const errorText = `Tool input is not valid JSON: ${call.inputError.message}`
    await onEvent?.({
      type: "tool-input-error",
      toolCallId: part.toolCallId,
      toolName: part.toolName,
      input: part.input,
      errorText,
    })
    return toolErrorResult(part, errorText)
  }

  const tool = tools.get(part.toolName)
  if (!tool) {
    const errorText = `Tool '${part.toolName}' is not available.`
    await onEvent?.({
      type: "tool-output-error",
      toolCallId: part.toolCallId,
      toolName: part.toolName,
      errorText,
    })
    return toolErrorResult(part, errorText)
  }

  let parsed: unknown
  try {
    parsed = tool.parseInput(coerceToolInput(tool.inputSchema, part.input))
  } catch (error) {
    const errorText = error instanceof Error ? error.message : "Tool input validation failed."
    await onEvent?.({
      type: "tool-input-error",
      toolCallId: part.toolCallId,
      toolName: part.toolName,
      input: part.input,
      errorText,
    })
    return toolErrorResult(part, errorText)
  }

  await onEvent?.({
    type: "tool-input-available",
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    input: part.input,
  })
  let output: JsonValue
  let modelOutput: ModelToolOutput
  try {
    const context = { signal, callId, toolCallId: part.toolCallId }
    output = await tool.execute(parsed, context)
    assertJsonValue(output, `tool '${part.toolName}' output`)
    modelOutput = tool.toModelOutput
      ? await tool.toModelOutput(output, context)
      : modelToolOutput(output)
    validateModelToolOutput(modelOutput, part.toolName)
  } catch (error) {
    const errorText = tool.errorText(error)
    // Only a public error is worded for the model; another may reach it as a bare "An error
    // occurred.", so it is logged here, or nothing would say what failed.
    if (!(error instanceof AgentToolPublicError) && !signal.aborted) {
      console.warn(
        `[SixbModels] Tool '${part.toolName}' failed in model call '${callId}' (tool call '${part.toolCallId}'):`,
        error
      )
    }
    await onEvent?.({
      type: "tool-output-error",
      toolCallId: part.toolCallId,
      toolName: part.toolName,
      errorText,
    })
    return toolErrorResult(part, errorText)
  }
  // Publication failures belong to the caller, not the tool's recoverable error channel.
  await onEvent?.({
    type: "tool-output-available",
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    output,
  })
  return {
    type: "tool-result",
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    output: modelOutput,
    ...(modelOutputMatchesOriginal(modelOutput, output) ? {} : { originalOutput: output }),
  }
}

function validateModelToolOutput(output: ModelToolOutput, toolName: string): void {
  if (output.type === "text" || output.type === "error-text") {
    if (typeof output.value !== "string") {
      throw new TypeError(`[SixbModels] Tool '${toolName}' model output must contain text.`)
    }
    return
  }
  if (output.type !== "json" && output.type !== "error-json") {
    throw new TypeError(
      `[SixbModels] Tool '${toolName}' returned an unsupported model output type.`
    )
  }
  assertJsonValue(output.value, `tool '${toolName}' model output`)
}

function modelOutputMatchesOriginal(output: ModelToolOutput, original: JsonValue): boolean {
  if (output.type === "text") return typeof original === "string" && output.value === original
  if (output.type === "json") return output.value === original
  return false
}

function modelToolOutput(value: JsonValue): ModelToolOutput {
  return typeof value === "string" ? { type: "text", value } : { type: "json", value }
}

function toolErrorResult(part: ModelToolCallPart, errorText: string): ModelToolResultPart {
  if (typeof errorText !== "string") {
    throw new TypeError(`[SixbModels] Tool '${part.toolName}' error text must be a string.`)
  }
  return {
    type: "tool-result",
    toolCallId: part.toolCallId,
    toolName: part.toolName,
    output: { type: "error-text", value: errorText },
  }
}

type MutableTextPart = {
  type: "text"
  text: string
  providerData?: ProviderData
  complete: boolean
}
type MutableReasoningPart = {
  type: "reasoning"
  text: string
  providerData?: ProviderData
  complete: boolean
}
type MutableToolCall = {
  type: "tool-call"
  toolCallId: string
  toolName: string
  inputText: string
  providerData?: ProviderData
  providerExecuted?: boolean
  dynamic?: boolean
  complete: boolean
}
type MutablePart =
  | MutableTextPart
  | MutableReasoningPart
  | MutableToolCall
  | ModelToolResultPart
  | ModelProviderStatePart

class StreamAccumulator {
  private readonly parts: MutablePart[] = []
  private readonly spans = new Map<string, MutableTextPart | MutableReasoningPart>()
  private readonly toolCalls = new Map<string, MutableToolCall>()
  private started = false
  private finished = false
  private finishReason: ModelFinishReason | undefined
  private rawFinishReason: string | undefined
  private contextWindowExceeded = false
  /** Whether the call handed its reader anything. */
  streamed = false
  /** Whether its reader failed: that failure is the reader's own, never the provider's. */
  readerFailed = false
  /** Who served the call, what it used and what the provider charged. */
  readonly meter = new LanguageModelCallMeter()
  private projectionError: Error | undefined

  constructor(private readonly reader: RunModelLoopInput["onEvent"]) {}

  private async onEvent(chunk: ModelUiChunk): Promise<void> {
    this.streamed = true
    try {
      await this.reader?.(chunk)
    } catch (error) {
      this.readerFailed = true
      throw error
    }
  }

  isFinished(): boolean {
    return this.finished
  }

  async accept(event: LanguageModelStreamEvent): Promise<void> {
    if (this.finished) {
      throw new ModelStreamError(`[SixbModels] Received '${event.type}' after stream finish.`)
    }
    switch (event.type) {
      case "stream-start":
        if (this.started) throw new ModelStreamError("[SixbModels] Duplicate stream-start event.")
        this.started = true
        return
      case "response-metadata":
        this.requireStarted(event.type)
        this.meter.accept(event)
        return
      case "text-start":
        await this.startText(event)
        return
      case "text-delta":
        await this.appendText(event, "text")
        return
      case "text-end":
        await this.endText(event, "text")
        return
      case "reasoning-start":
        await this.startReasoning(event)
        return
      case "reasoning-delta":
        await this.appendText(event, "reasoning")
        return
      case "reasoning-end":
        await this.endText(event, "reasoning")
        return
      case "tool-input-start":
        await this.startTool(event)
        return
      case "tool-input-delta":
        await this.appendTool(event)
        return
      case "tool-input-end":
        this.endTool(event)
        return
      case "tool-call":
        await this.completeTool(event)
        return
      case "tool-result":
        this.addProviderToolResult(event)
        return
      case "provider-state":
        if (typeof event.providerId !== "string" || event.providerId.length === 0) {
          this.captureProjectionError(
            new ModelStreamError("[SixbModels] Provider state requires a nonempty provider ID.")
          )
          return
        }
        if (this.captureProviderState(event.data)) {
          this.parts.push({
            type: "provider-state",
            providerId: event.providerId,
            data: event.data,
          })
        }
        return
      case "finish":
        this.requireStarted(event.type)
        validateUsage(event.usage)
        this.captureProviderData(event.providerData)
        this.finished = true
        this.finishReason = event.finishReason
        this.rawFinishReason = event.rawFinishReason
        this.contextWindowExceeded = event.contextWindowExceeded === true
        this.meter.accept(event)
        return
      case "error":
        throw event.error instanceof Error
          ? event.error
          : new ModelProviderError("[SixbModels] Provider stream failed.", "unknown", "unknown", {
              cause: event.error,
            })
    }
  }

  complete(): CompletedResponse {
    if (!this.started) throw new ModelStreamError("[SixbModels] Stream did not start.")
    if (!this.finished || !this.finishReason) {
      throw new ModelStreamError("[SixbModels] Stream ended without a finish event.")
    }
    if (this.finishReason === "length") this.settleTruncatedParts()
    for (const part of this.parts) {
      if ("complete" in part && !part.complete) {
        throw new ModelStreamError(
          `[SixbModels] Stream finished with incomplete ${part.type} content.`
        )
      }
    }
    const parsed = this.parseParts(false)
    const facts = this.meter.facts()
    return {
      // What its reasoning costs to read again, as the step's own count says, travels with it.
      content: withBilledReasoning(parsed.content, facts.usage.reasoningOutputTokens),
      toolCalls: parsed.toolCalls,
      finishReason: this.finishReason,
      ...(this.rawFinishReason === undefined ? {} : { rawFinishReason: this.rawFinishReason }),
      ...(this.contextWindowExceeded ? { contextWindowExceeded: true } : {}),
      ...facts,
      ...(this.projectionError === undefined ? {} : { projectionError: this.projectionError }),
    }
  }

  /**
   * The output limit explains spans a provider left open: streamed text and reasoning are kept as
   * written, and an unfinished tool call is dropped, never executed.
   */
  private settleTruncatedParts(): void {
    for (let index = this.parts.length - 1; index >= 0; index -= 1) {
      const part = this.parts[index]
      if (part === undefined || !("complete" in part) || part.complete) continue
      if (part.type === "tool-call") {
        this.parts.splice(index, 1)
        this.toolCalls.delete(part.toolCallId)
      } else {
        part.complete = true
      }
    }
  }

  partialContent(): readonly ModelAssistantPart[] {
    return this.parseParts(true).content
  }

  private parseParts(partial: boolean): {
    readonly content: ModelAssistantPart[]
    readonly toolCalls: ParsedToolCall[]
  } {
    const content: ModelAssistantPart[] = []
    const toolCalls: ParsedToolCall[] = []
    for (const part of this.parts) {
      if (part.type === "text") {
        if ((!partial || part.text.length > 0) && (part.complete || partial)) {
          content.push({
            type: "text",
            text: part.text,
            ...(part.providerData === undefined ? {} : { providerData: part.providerData }),
          })
        }
      } else if (part.type === "reasoning") {
        if (part.complete) {
          content.push({
            type: "reasoning",
            text: part.text,
            ...(part.providerData === undefined ? {} : { providerData: part.providerData }),
          })
        }
      } else if (part.type === "tool-call") {
        if (!part.complete) continue
        let value: JsonValue = null
        let inputError: Error | undefined
        try {
          const parsed: unknown = JSON.parse(part.inputText)
          if (!isJsonValue(parsed)) throw new TypeError("input is not a JSON value")
          value = parsed
        } catch (error) {
          inputError = error instanceof Error ? error : new Error(String(error))
        }
        const call: ModelToolCallPart = {
          type: "tool-call",
          toolCallId: part.toolCallId,
          toolName: part.toolName,
          input: value,
          ...(part.providerData === undefined ? {} : { providerData: part.providerData }),
          ...(part.providerExecuted === undefined
            ? {}
            : { providerExecuted: part.providerExecuted }),
          ...(part.dynamic === undefined ? {} : { dynamic: part.dynamic }),
        }
        content.push(call)
        toolCalls.push({ part: call, ...(inputError === undefined ? {} : { inputError }) })
      } else {
        content.push(part)
      }
    }
    return { content, toolCalls }
  }

  private async startText(
    event: Extract<LanguageModelStreamEvent, { type: "text-start" }>
  ): Promise<void> {
    this.requireStarted(event.type)
    this.assertNewSpan(event.id)
    const providerData = this.captureProviderData(event.providerData)
    const part: MutableTextPart = {
      type: "text",
      text: "",
      complete: false,
      ...(providerData === undefined ? {} : { providerData }),
    }
    this.spans.set(event.id, part)
    this.parts.push(part)
    await this.onEvent({ type: "text-start", id: event.id })
  }

  private async startReasoning(
    event: Extract<LanguageModelStreamEvent, { type: "reasoning-start" }>
  ): Promise<void> {
    this.requireStarted(event.type)
    this.assertNewSpan(event.id)
    const providerData = this.captureProviderData(event.providerData)
    const part: MutableReasoningPart = {
      type: "reasoning",
      text: "",
      complete: false,
      ...(providerData === undefined ? {} : { providerData }),
    }
    this.spans.set(event.id, part)
    this.parts.push(part)
    await this.onEvent({ type: "reasoning-start", id: event.id })
  }

  private async appendText(
    event: Extract<LanguageModelStreamEvent, { type: "text-delta" | "reasoning-delta" }>,
    expected: "text" | "reasoning"
  ): Promise<void> {
    const part = this.spans.get(event.id)
    if (!part || part.type !== expected || part.complete) {
      throw new ModelStreamError(
        `[SixbModels] ${event.type} references unopened ${expected} span '${event.id}'.`
      )
    }
    part.text += event.delta
    await this.onEvent({ type: event.type, id: event.id, delta: event.delta })
  }

  private async endText(
    event: Extract<LanguageModelStreamEvent, { type: "text-end" | "reasoning-end" }>,
    expected: "text" | "reasoning"
  ): Promise<void> {
    const part = this.spans.get(event.id)
    if (!part || part.type !== expected || part.complete) {
      throw new ModelStreamError(
        `[SixbModels] ${event.type} references unopened ${expected} span '${event.id}'.`
      )
    }
    part.providerData = mergeProviderData(
      part.providerData,
      this.captureProviderData(event.providerData)
    )
    part.complete = true
    this.spans.delete(event.id)
    await this.onEvent({ type: event.type, id: event.id })
  }

  private async startTool(
    event: Extract<LanguageModelStreamEvent, { type: "tool-input-start" }>
  ): Promise<void> {
    this.requireStarted(event.type)
    if (
      typeof event.id !== "string" ||
      !event.id ||
      typeof event.toolName !== "string" ||
      !event.toolName
    ) {
      throw new ModelStreamError("[SixbModels] Tool calls require nonempty IDs and names.")
    }
    if (this.toolCalls.has(event.id)) {
      throw new ModelStreamError(`[SixbModels] Duplicate tool call ID '${event.id}'.`)
    }
    const providerData = this.captureProviderData(event.providerData)
    const part: MutableToolCall = {
      type: "tool-call",
      toolCallId: event.id,
      toolName: event.toolName,
      inputText: "",
      complete: false,
      ...(providerData === undefined ? {} : { providerData }),
      ...(event.providerExecuted === undefined ? {} : { providerExecuted: event.providerExecuted }),
      ...(event.dynamic === undefined ? {} : { dynamic: event.dynamic }),
    }
    this.toolCalls.set(event.id, part)
    this.parts.push(part)
    await this.onEvent({
      type: "tool-input-start",
      toolCallId: event.id,
      toolName: event.toolName,
    })
  }

  private async appendTool(
    event: Extract<LanguageModelStreamEvent, { type: "tool-input-delta" }>
  ): Promise<void> {
    const part = this.toolCalls.get(event.id)
    if (!part || part.complete) {
      throw new ModelStreamError(
        `[SixbModels] tool-input-delta references unopened tool call '${event.id}'.`
      )
    }
    part.inputText += event.delta
    await this.onEvent({
      type: "tool-input-delta",
      toolCallId: event.id,
      toolName: part.toolName,
      inputTextDelta: event.delta,
    })
  }

  private endTool(event: Extract<LanguageModelStreamEvent, { type: "tool-input-end" }>): void {
    const part = this.toolCalls.get(event.id)
    if (!part || part.complete) {
      throw new ModelStreamError(
        `[SixbModels] tool-input-end references unopened tool call '${event.id}'.`
      )
    }
    part.providerData = mergeProviderData(
      part.providerData,
      this.captureProviderData(event.providerData)
    )
    part.complete = true
  }

  private async completeTool(
    event: Extract<LanguageModelStreamEvent, { type: "tool-call" }>
  ): Promise<void> {
    await this.startTool({
      type: "tool-input-start",
      id: event.toolCallId,
      toolName: event.toolName,
      ...(event.providerData === undefined ? {} : { providerData: event.providerData }),
      ...(event.providerExecuted === undefined ? {} : { providerExecuted: event.providerExecuted }),
      ...(event.dynamic === undefined ? {} : { dynamic: event.dynamic }),
    })
    const part = this.toolCalls.get(event.toolCallId)
    if (!part) throw new ModelStreamError("[SixbModels] Failed to index completed tool call.")
    part.inputText = event.input
    part.complete = true
  }

  private addProviderToolResult(
    event: Extract<LanguageModelStreamEvent, { type: "tool-result" }>
  ): void {
    if (!this.captureJsonValue(event.output, "provider tool result")) return
    const providerData = this.captureProviderData(event.providerData)
    this.parts.push({
      type: "tool-result",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      output: event.isError
        ? { type: "error-json", value: event.output }
        : modelToolOutput(event.output),
      providerExecuted: event.providerExecuted ?? true,
      ...(event.dynamic === undefined ? {} : { dynamic: event.dynamic }),
      ...(providerData === undefined ? {} : { providerData }),
    })
  }

  private captureProviderData(data: ProviderData | undefined): ProviderData | undefined {
    if (data === undefined) return undefined
    try {
      return normalizeProviderData(data)
    } catch (error) {
      this.captureProjectionError(error)
      return undefined
    }
  }

  private captureProviderState(value: unknown): value is JsonValue {
    if (!this.captureJsonValue(value, "provider state")) return false
    if (JSON.stringify(value).length > MAX_PROVIDER_DATA_BYTES) {
      this.captureProjectionError(
        new ModelStreamError(
          `[SixbModels] Provider state exceeds the ${MAX_PROVIDER_DATA_BYTES}-byte response limit.`
        )
      )
      return false
    }
    return true
  }

  private captureJsonValue(value: unknown, label: string): value is JsonValue {
    try {
      assertJsonValue(value, label)
      return true
    } catch (error) {
      this.captureProjectionError(error)
      return false
    }
  }

  private captureProjectionError(error: unknown): void {
    this.projectionError ??= error instanceof Error ? error : new Error(String(error))
  }

  private requireStarted(type: string): void {
    if (!this.started) {
      throw new ModelStreamError(`[SixbModels] Received '${type}' before stream-start.`)
    }
  }

  private assertNewSpan(id: string): void {
    if (!id) throw new ModelStreamError("[SixbModels] Content span IDs must not be empty.")
    if (this.spans.has(id)) {
      throw new ModelStreamError(`[SixbModels] Duplicate open content span '${id}'.`)
    }
  }
}

function validateUsage(usage: ModelUsage): void {
  for (const [key, value] of Object.entries(usage)) {
    if (key === "raw") {
      if (value !== undefined) assertJsonValue(value, "raw model usage")
      continue
    }
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
      throw new ModelStreamError(`[SixbModels] Usage field '${key}' must be a nonnegative integer.`)
    }
  }
}

function normalizeProviderData(value: ProviderData): ProviderData {
  const data = omitUndefinedObjectProperties(value)
  assertJsonValue(data, "provider data")
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new TypeError("[SixbModels] provider data must be a JSON object.")
  }
  if (JSON.stringify(data).length > MAX_PROVIDER_DATA_BYTES) {
    throw new ModelStreamError(
      `[SixbModels] Provider data exceeds the ${MAX_PROVIDER_DATA_BYTES}-byte response limit.`
    )
  }
  return data
}

/** Normalize absent metadata fields at ingestion, leaving non-JSON values for validation. */
function omitUndefinedObjectProperties(value: unknown, seen = new Set<object>()): unknown {
  if (typeof value !== "object" || value === null || seen.has(value)) return value
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((entry) => omitUndefinedObjectProperties(entry, seen))
    }
    if (!isPlainRecord(value)) return value
    return Object.fromEntries(
      Reflect.ownKeys(value)
        .filter((key) => Object.prototype.propertyIsEnumerable.call(value, key))
        .map((key) => [key, Reflect.get(value, key)] as const)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, omitUndefinedObjectProperties(entry, seen)])
    )
  } finally {
    seen.delete(value)
  }
}

function mergeProviderData(
  first: ProviderData | undefined,
  second: ProviderData | undefined
): ProviderData | undefined {
  if (first === undefined) return second
  if (second === undefined) return first
  return { ...first, ...second }
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  )
}
