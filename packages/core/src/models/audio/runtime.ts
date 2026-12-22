import { randomUUID } from "node:crypto"
import { assertModelAccess } from "../../authorization"
import type { BlobStorage, FileRef } from "../../blob-storage/types"
import type { ExecutionContext } from "../../execution"
import type { SixbRuntimeContext } from "../../runtime/types"
import type { ModelCatalog } from "../catalog"
import type { ModelCallEndEvent } from "../events"
import { accountFailedModelCall } from "../execution/failed-call"
import type { AiModelCallRecorder } from "../execution/model-call-recorder"
import type { ModelExecutionSession } from "../execution/session"
import { prepareModelInputBytes, prepareModelInputFile, readModelInputFile } from "../input-file"
import { estimateModelCall, type ModelMoney } from "../pricing"
import { assertTranscriptionModel } from "./catalog"
import { TranscriptionModelResponseError } from "./errors"
import { createSpeak } from "./speech"
import type {
  AudioData,
  AudioModelsRuntime,
  TranscriptionModel,
  TranscriptionModelResponseMetadata,
  TranscriptionModelResult,
  TranscriptionOutput,
  TranscriptionSegment,
  TranscriptionWord,
} from "./types"

/** What audio calls read of their runtime: who calls, to admit them. */
export type AudioRuntimeContext = Pick<
  SixbRuntimeContext,
  "projectId" | "runtimeAuthorization" | "authorization"
>

export function createAudioRuntime(
  runtime: AudioRuntimeContext,
  execution: ExecutionContext,
  catalog: ModelCatalog | undefined,
  session: ModelExecutionSession,
  blobs: BlobStorage | undefined
): AudioModelsRuntime {
  return {
    speak: createSpeak(runtime, execution, catalog, session, blobs),
    async transcribe(input) {
      assertModelAccess(runtime, execution, "models.audio.transcribe")

      const { mediaType, sizeBytes, read } = prepareAudio(input.audio, blobs)

      const signal = session.signal(input.signal)
      signal.throwIfAborted()

      const binding = selectModel(catalog, input.model)
      assertTranscriptionModel(binding)
      assertFileSupport(binding, sizeBytes, mediaType)

      const accounting = await session.accounting()
      accounting.assertHealthy()

      const model = binding.resolve ? await binding.resolve() : binding
      assertTranscriptionModel(model)
      if (model.providerId !== binding.providerId || model.modelId !== binding.modelId) {
        throw new TypeError(
          "[SixbModels] Resolved transcription model identity does not match the selected model."
        )
      }
      assertFileSupport(model, sizeBytes, mediaType)

      signal.throwIfAborted()
      const bytes = await read(signal)
      accounting.assertHealthy()

      const reservationCost = estimateReservationCost(model, bytes.byteLength, mediaType)
      const callId = `call_${randomUUID()}`
      await accounting.admitCall({
        callId,
        providerId: model.providerId,
        modelId: model.modelId,
        modelKind: "transcription",
        inputTokens: { status: "unavailable", reason: "nonTextInput" },
        outputTokenAllowance: 0,
        reservationCost,
      })

      let result: TranscriptionModelResult
      try {
        signal.throwIfAborted()
        result = await model.transcribe({ audio: bytes, mediaType, signal })
      } catch (error) {
        const record = (metadata: TranscriptionModelResponseMetadata) =>
          recordTranscription(accounting, model, callId, metadata)
        if (error instanceof TranscriptionModelResponseError) await record(error.metadata)
        else await accountFailedModelCall(accounting, callId, error, record)
        throw error
      }

      // A completed, billable reply must survive cancellation and transcript validation failures.
      const event = await recordTranscription(accounting, model, callId, result ?? {})
      signal.throwIfAborted()
      const output = transcriptOutput(result, model)

      return { output, usage: event.usage, cost: event.cost, callId }
    },
  }
}

/**
 * The validated transcript. A word list a caller cannot trust is worse than none: a playhead
 * would seek to a timestamp that is not there. Refuse the reply instead, as for a missing text;
 * billing for it was recorded already.
 */
function transcriptOutput(
  result: TranscriptionModelResult | undefined,
  model: TranscriptionModel
): TranscriptionOutput {
  const refuse = () =>
    new TranscriptionModelResponseError(
      "[SixbModels] Invalid transcription response.",
      model.providerId,
      model.modelId,
      result ?? {}
    )

  const output = result?.output
  if (typeof output?.text !== "string") throw refuse()
  if (output.language !== undefined && (typeof output.language !== "string" || !output.language)) {
    throw refuse()
  }

  const segments = transcriptSegments(output.segments)
  if (segments === null) throw refuse()
  const described = {
    text: output.text,
    ...(segments.length ? { segments } : {}),
    ...(output.language ? { language: output.language } : {}),
  }

  const words: readonly unknown[] | undefined = output.words
  if (words === undefined) return described
  if (!Array.isArray(words)) throw refuse()

  const timed: TranscriptionWord[] = []
  for (const word of words) {
    const entry = word as Partial<TranscriptionWord> | null | undefined
    if (
      typeof entry?.text !== "string" ||
      !entry.text ||
      !isMillisecond(entry.startMs) ||
      !isMillisecond(entry.endMs) ||
      entry.endMs < entry.startMs ||
      (entry.speaker !== undefined && (typeof entry.speaker !== "string" || !entry.speaker))
    ) {
      throw refuse()
    }
    timed.push({
      text: entry.text,
      startMs: entry.startMs,
      endMs: entry.endMs,
      ...(entry.speaker === undefined ? {} : { speaker: entry.speaker }),
    })
  }

  // An empty list says nothing; the absent field is the one way to say "no words".
  return timed.length ? { ...described, words: timed } : described
}

/** The segments as they were timed; null when one cannot be trusted, as a word cannot. */
function transcriptSegments(segments: unknown): TranscriptionSegment[] | null {
  if (segments === undefined) return []
  if (!Array.isArray(segments)) return null

  const timed: TranscriptionSegment[] = []
  for (const segment of segments) {
    const entry = segment as Partial<TranscriptionSegment> | null | undefined
    if (
      typeof entry?.text !== "string" ||
      !isMillisecond(entry.startMs) ||
      !isMillisecond(entry.endMs) ||
      entry.endMs < entry.startMs ||
      (entry.speaker !== undefined && (typeof entry.speaker !== "string" || !entry.speaker))
    ) {
      return null
    }
    timed.push({
      text: entry.text,
      startMs: entry.startMs,
      endMs: entry.endMs,
      ...(entry.speaker === undefined ? {} : { speaker: entry.speaker }),
    })
  }
  return timed
}

function isMillisecond(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

interface PreparedAudio {
  readonly mediaType: string
  readonly sizeBytes: number
  read(signal: AbortSignal): Promise<Uint8Array>
}

/** Snapshot the caller's audio before the first await: its bytes, or a stored file's reference. */
function prepareAudio(input: FileRef | AudioData, blobs: BlobStorage | undefined): PreparedAudio {
  if (typeof input === "object" && input !== null && "data" in input) {
    const { bytes, mediaType } = prepareModelInputBytes(input, "audio")
    return { mediaType, sizeBytes: bytes.byteLength, read: async () => bytes }
  }

  const { file, mediaType } = prepareModelInputFile(input, "audio")
  if (!blobs) {
    throw new Error("[SixbModels] Transcribing a stored file requires blob storage.")
  }

  return {
    mediaType,
    sizeBytes: file.sizeBytes,
    read: (signal) => readModelInputFile(blobs, file, signal),
  }
}

function selectModel(
  catalog: ModelCatalog | undefined,
  requested: TranscriptionModel | undefined
): TranscriptionModel {
  // A model the caller passes runs as given, listed or not; the catalog supplies the default.
  const selected = requested ?? catalog?.audio?.transcription?.default.model
  if (!selected) {
    throw new Error(
      "[SixbModels] Configure models.audio.transcription in createSixb() or supply a model to transcribe()."
    )
  }

  return selected
}

function assertFileSupport(model: TranscriptionModel, sizeBytes: number, mediaType: string): void {
  if (sizeBytes > model.definition.maxInputBytes) {
    throw new RangeError(
      `[SixbModels] Audio exceeds the model's ${model.definition.maxInputBytes}-byte input limit.`
    )
  }
  if (model.definition.mediaTypes && !model.definition.mediaTypes.includes(mediaType)) {
    throw new TypeError(
      `[SixbModels] Audio media type '${mediaType}' is not supported by the selected model.`
    )
  }
}

function estimateReservationCost(
  model: TranscriptionModel,
  sizeBytes: number,
  mediaType: string
): ModelMoney | undefined {
  try {
    return model.costEstimator?.estimateReservation?.({ sizeBytes, mediaType })
  } catch {
    // Optional pricing cannot bypass an enforced budget: admission fails closed without it.
    return undefined
  }
}

async function recordTranscription(
  accounting: AiModelCallRecorder,
  model: TranscriptionModel,
  callId: string,
  metadata: TranscriptionModelResponseMetadata
): Promise<ModelCallEndEvent> {
  const usage = metadata.usage ?? {}
  const estimate = estimateModelCall(model, {
    usage,
    route: metadata.route,
    responseModelId: metadata.responseModelId,
  })
  const event: ModelCallEndEvent = {
    callId,
    modelKind: "transcription",
    providerId: model.providerId,
    modelId: model.modelId,
    responseId: metadata.providerIds?.responseId ?? callId,
    providerIds: metadata.providerIds,
    responseModelId: metadata.responseModelId,
    usage,
    cost: metadata.reportedCost ? { status: "reported", ...metadata.reportedCost } : estimate,
    ...(metadata.reportedCost ? { estimate } : {}),
    route: metadata.route,
  }

  await accounting.onModelCallEnd(event)
  return event
}
