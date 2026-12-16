import { captureSixbFailure, createSixbError, isSixbError } from "../../errors/internal"
import type { ExecutionScope } from "../../execution/types"
import type { PreparedObjectVector } from "../../materialization/vectors"
import {
  EmbeddingModelResponseError,
  type EmbeddingModelResult,
  sameEmbeddingModel,
} from "../../models/embedding-model"
import { ModelProviderError } from "../../models/errors"
import { bindEmbeddingModels } from "../../models/execution/embedding"
import { ModelExecutionSession } from "../../models/execution/session"
import { isRateLimited, rateLimitDelayMs } from "../../models/rate-limit"
import type { SixbHostContext } from "../../runtime/types"
import {
  VECTOR_INDEXING_FAILURE_CODES,
  type VectorIndexingWork,
} from "../../storage/ontology/vector-indexing"
import { fail, retryAt, VectorIndexingDeferred } from "./indexing-shared"
import { INDEXING_EMBEDDING_TIMEOUT_MS, normalizeVector } from "./profile"
import {
  continuesRefusals,
  modelRefusedSince,
  pauseModel,
  RATE_LIMIT_DEADLINE_MS,
  resumeModel,
} from "./rate-limit-pause"

export interface PreparedIndexingWork {
  readonly work: VectorIndexingWork
  readonly input: PreparedObjectVector
}

interface GenerationAttempt {
  readonly runtime: SixbHostContext
  readonly entries: readonly PreparedIndexingWork[]
  readonly unsent: readonly VectorIndexingWork[]
  readonly signal: AbortSignal
  /** Running means the durable claim succeeded; budget admission may still be pending. */
  phase: "pending" | "claiming" | "running"
}

/**
 * One accounted provider call, with durable admission and atomic result persistence. `unsent` is
 * the group's work after this call: when the provider rejects the model or its credentials, it
 * fails too, in the same report, and this returns true.
 */
export async function generateVectors(
  runtime: SixbHostContext,
  entries: readonly PreparedIndexingWork[],
  scope: ExecutionScope,
  attempt: number,
  signal: AbortSignal,
  unsent: readonly VectorIndexingWork[] = []
): Promise<boolean> {
  const first = entries[0]!
  const profile = runtime.ontology.resolveObjectType(first.work.ref.objectTypeId).search!.vectors![
    first.work.profile
  ]!
  const generation: GenerationAttempt = { runtime, entries, unsent, signal, phase: "pending" }

  const session = new ModelExecutionSession(
    { ...runtime, runtimeAuthorization: scope.authorization },
    scope.execution
  )
  session.bind({
    attempt,
    signal,
    embeddingAdmission: (admit) => admitGeneration(generation, admit),
  })

  try {
    const model = bindEmbeddingModels(runtime.embeddingModels, session)?.getByRef({
      provider: profile.model.providerId,
      modelId: profile.model.modelId,
    })?.model

    if (!model || !sameEmbeddingModel(model, profile.model)) {
      throw createSixbError(
        "vector.model_unavailable",
        "[Sixb] Vector indexing requires the profile's configured embedding model."
      )
    }

    const result = await model.embed({
      texts: entries.map((entry) => entry.input.text),
      purpose: "document",
      signal: AbortSignal.any([signal, AbortSignal.timeout(INDEXING_EMBEDDING_TIMEOUT_MS)]),
    })
    resumeModel(runtime, first.work)
    const values = normalizeEmbeddingResult(
      result,
      entries.length,
      profile.model.definition.dimensions
    )

    // Persist every surviving result atomically before any vector is published.
    await runtime.storage.ontology.vectorIndexing!.updateBatch({
      projectId: runtime.projectId,
      updates: entries.map(({ work }, index) => ({
        id: work.id,
        expectedStatus: "running",
        status: "ready",
        values: values[index]!,
        availableAt: new Date().toISOString(),
      })),
    })
    return false
  } catch (error) {
    return handleGenerationFailure(generation, error)
  }
}

async function admitGeneration(
  generation: GenerationAttempt,
  admit: () => Promise<void>
): Promise<void> {
  generation.signal.throwIfAborted()
  generation.phase = "claiming"

  const claimed = await transitionWork(generation, "pending", "running", { requireAll: true })
  generation.phase = claimed ? "running" : "pending"

  if (!claimed) {
    if (generation.entries.length === 1) {
      throw new Error("[Sixb] Vector indexing request was superseded.")
    }
    throw new VectorIndexingDeferred(new Date().toISOString())
  }

  try {
    await admit()
  } catch (error) {
    await transitionWork(generation, "running", "pending")
    generation.phase = "pending"
    throw error
  }
}

function normalizeEmbeddingResult(
  result: EmbeddingModelResult,
  count: number,
  dimensions: number
): readonly (readonly number[])[] {
  try {
    if (!Array.isArray(result?.vectors) || result.vectors.length !== count) {
      throw new Error("Unexpected vector count")
    }

    return result.vectors.map((vector) => normalizeVector(vector, dimensions))
  } catch (cause) {
    throw createSixbError("vector.response_invalid", "[Sixb] Invalid embedding batch response.", {
      cause,
    })
  }
}

async function handleGenerationFailure(
  generation: GenerationAttempt,
  error: unknown
): Promise<boolean> {
  // No provider call can start while the storage claim is unresolved. Retry delivery,
  // not inference; an ambiguously committed claim will be fenced as running on redelivery.
  if (generation.phase === "claiming" || error instanceof VectorIndexingDeferred) {
    throw error
  }

  if (generation.phase === "pending") {
    if (
      isSixbError(error) &&
      (error.code === "ai.usage_limit_exceeded" || error.code === "ai.usage_limit_unavailable")
    ) {
      const availableAt = retryAt(error.details)
      await transitionWork(generation, "pending", "pending", { availableAt })
      throw new VectorIndexingDeferred(availableAt)
    }

    if (generation.signal.aborted) throw error
  }

  if (generation.phase === "running" && isRateLimited(error)) {
    const deferred = await deferRateLimited(generation, error)
    if (deferred) throw deferred
  }

  const status = generation.phase
  const rejected = rejectsEveryCall(error)
  const works = [
    ...generation.entries.map(({ work }) => ({ ...work, status })),
    ...(rejected ? generation.unsent : []),
  ]
  await fail(generation.runtime, works, vectorFailure(error))
  return rejected
}

/** The provider rejects the credentials or the model, not the input: every call would fail. */
function rejectsEveryCall(error: unknown): boolean {
  return error instanceof ModelProviderError && [401, 403, 404].includes(error.status ?? 0)
}

/**
 * Puts a refused group back to pending, whole, to be sent again. It waits half as long as it has
 * been refused so far, so a lasting limit is asked less often. A group fails once it, or its model
 * without accepting a call since, has been refused for a day.
 */
async function deferRateLimited(
  generation: GenerationAttempt,
  error: ModelProviderError
): Promise<VectorIndexingDeferred | undefined> {
  const { runtime, entries } = generation
  const now = Date.now()
  const since = Math.min(...entries.map(({ work }) => firstRefusedAt(work) ?? now))
  const modelSince = modelRefusedSince(runtime, entries[0]!.work) ?? now
  if (now - Math.min(since, modelSince) >= RATE_LIMIT_DEADLINE_MS) return undefined

  const availableAt = new Date(now + rateLimitDelayMs(error, (now - since) / 2)).toISOString()

  // The pending row keeps the refusal it waits out, dated from the first one.
  const refusal = captureSixbFailure(vectorFailure(error), {
    allowedCodes: VECTOR_INDEXING_FAILURE_CODES,
    defaultCode: "internal.unexpected",
    at: new Date(since),
  })
  await runtime.storage.ontology.vectorIndexing!.updateBatch({
    projectId: runtime.projectId,
    updates: entries.map(({ work }) => ({
      id: work.id,
      expectedStatus: "running",
      status: "pending",
      availableAt,
      error: refusal,
    })),
  })
  generation.phase = "pending"
  pauseModel(runtime, entries[0]!.work, availableAt, since)
  return new VectorIndexingDeferred(availableAt)
}

/**
 * When the provider first refused the work, if it is still waiting out that rate limit. Work that
 * came back long after it was due, or waited out a budget meanwhile, starts over.
 */
function firstRefusedAt(work: VectorIndexingWork): number | undefined {
  if (work.error?.code !== "vector.rate_limited") return undefined
  return continuesRefusals(Date.parse(work.availableAt)) ? Date.parse(work.error.at) : undefined
}

/** The durable code for a failed call; anything unrecognized stays internal.unexpected. */
function vectorFailure(error: unknown): unknown {
  if (error instanceof EmbeddingModelResponseError) {
    return createSixbError("vector.response_invalid", "[Sixb] Invalid embedding batch response.", {
      cause: error,
    })
  }
  if (error instanceof ModelProviderError) {
    const code = isRateLimited(error) ? "vector.rate_limited" : "vector.provider_failed"
    return createSixbError(code, error.message, { cause: error })
  }
  return error
}

function transitionWork(
  generation: GenerationAttempt,
  expectedStatus: VectorIndexingWork["status"],
  status: VectorIndexingWork["status"],
  options: { availableAt?: string; requireAll?: boolean } = {}
): Promise<boolean> {
  const { runtime, entries } = generation
  const availableAt = options.availableAt ?? new Date().toISOString()

  return runtime.storage.ontology.vectorIndexing!.updateBatch({
    projectId: runtime.projectId,
    requireAll: options.requireAll ?? false,
    updates: entries.map(({ work }) => ({ id: work.id, expectedStatus, status, availableAt })),
  })
}
