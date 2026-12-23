import { isPlainRecord } from "../../json"
import type { AiModelCallReservationIdentity } from "../../storage"
import type { ModelKind } from "../definitions"
import type { ModelMessage } from "../messages"
import type { ModelCostEstimator, ModelMoney } from "../pricing"

/**
 * Default output ceiling when a call and its resolved model supply no limit, and the most output a
 * call reserves.
 */
export const AI_MODEL_CALL_OUTPUT_TOKEN_ALLOWANCE = 4_096

export type AiModelCallInputTokenEstimate =
  | {
      readonly status: "estimated"
      readonly tokens: number
      readonly method: "utf8BytesDividedByFour" | "providerCount"
    }
  | {
      readonly status: "unavailable"
      readonly reason: "nonTextInput" | "unserializableInput"
    }

/** One provider request, as admission estimates it before it is sent. */
export interface AiModelCallAdmissionRequest {
  readonly callId: string
  readonly providerId: string
  readonly modelId: string
  /** Selects the applicable limit meters; transcription and reranking skip token limits. */
  readonly modelKind?: ModelKind
  readonly costEstimator?: ModelCostEstimator
  /** A non-token estimate, computed by the resolved binding before inference. */
  readonly reservationCost?: ModelMoney
  readonly inputTokens: AiModelCallInputTokenEstimate
  readonly outputTokenAllowance: number
  readonly estimatedTotalTokens?: number
}

/** Provider-neutral snapshot passed to aggregate-budget admission before a provider request. */
export interface AiModelCallAdmissionInput extends AiModelCallAdmissionRequest {
  readonly projectId: string
  readonly executionId: string
  readonly attempt: number
  readonly requesterGroupIds: readonly string[]
}

export interface AiModelCallAdmissionDecision {
  /** Active means accounting must reconcile the reservation for this provider attempt. */
  readonly reservation: "active" | "none"
}

export type BeforeAiModelCall = (
  input: AiModelCallAdmissionInput
) => AiModelCallAdmissionDecision | Promise<AiModelCallAdmissionDecision>

export type MarkAiModelCallUnknown = (input: AiModelCallReservationIdentity) => void | Promise<void>

/**
 * Estimate the exact, prepared provider request without requiring a provider-specific tokenizer.
 *
 * The heuristic is intentionally explicit so reservations are reproducible. Non-text inputs are
 * reported as unavailable; an enforced token or cost policy can then fail closed instead of
 * pretending that an image or another file has no token cost.
 */
export function estimateAiModelCallInputTokens(input: {
  readonly prompt: readonly ModelMessage[]
  readonly tools: unknown
  readonly responseFormat: unknown
}): AiModelCallInputTokenEstimate {
  if (hasFileInput(input.prompt)) {
    return { status: "unavailable", reason: "nonTextInput" }
  }

  let serialized: string | undefined
  try {
    serialized = JSON.stringify(input, withoutOriginalOutput)
  } catch {
    return { status: "unavailable", reason: "unserializableInput" }
  }
  if (serialized === undefined) {
    return { status: "unavailable", reason: "unserializableInput" }
  }

  const bytes = new TextEncoder().encode(serialized).byteLength
  return {
    status: "estimated",
    tokens: estimateTokensFromBytes(bytes),
    method: "utf8BytesDividedByFour",
  }
}

/** A tool's full result stays beside the shorter one the model reads, and is never sent. */
function withoutOriginalOutput(_key: string, value: unknown): unknown {
  return isPlainRecord(value) && value.type === "tool-result"
    ? { ...value, originalOutput: undefined }
    : value
}

/** About how many tokens UTF-8 text takes, for any model's tokenizer. */
export function estimateTokensFromBytes(bytes: number): number {
  return Math.ceil(bytes / 4)
}

export function aiModelCallOutputTokenAllowance(maxOutputTokens: number | undefined): number {
  if (maxOutputTokens === undefined) return AI_MODEL_CALL_OUTPUT_TOKEN_ALLOWANCE
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0) {
    throw new TypeError(
      "[SixbModels] AI model-call maxOutputTokens must be a positive safe integer."
    )
  }
  return maxOutputTokens
}

/**
 * The output a language call reserves. An agent asks for all its model can write, far more than an
 * answer takes: reserved whole, one call would hold more than a small limit has, and one that got no
 * reply would count for all of it.
 */
export function reservedOutputTokens(maxOutputTokens: number | undefined): number {
  return Math.min(
    aiModelCallOutputTokenAllowance(maxOutputTokens),
    AI_MODEL_CALL_OUTPUT_TOKEN_ALLOWANCE
  )
}

export function estimatedAiModelCallTotalTokens(
  inputTokens: AiModelCallInputTokenEstimate,
  outputTokenAllowance: number
): number | undefined {
  if (inputTokens.status !== "estimated") return undefined
  const total = inputTokens.tokens + outputTokenAllowance
  if (!Number.isSafeInteger(total)) {
    throw new TypeError("[SixbModels] AI model-call token estimate exceeds the safe range.")
  }
  return total
}

/**
 * Files are the only input that is not text. What tools were sent and returned, and the state a
 * provider keeps for replay, such as its encrypted reasoning, all reach the model as JSON.
 */
function hasFileInput(messages: readonly ModelMessage[]): boolean {
  return messages.some(
    (message) => message.role === "user" && message.content.some((part) => part.type === "file")
  )
}
