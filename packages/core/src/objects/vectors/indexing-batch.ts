import type { OntologyMaterializerContract } from "../../materializer/materializer"
import type { EmbeddingBatchLimits } from "../../models/embedding-model"
import type { SixbHostContext } from "../../runtime/types"
import type { VectorIndexingWork } from "../../storage/ontology/vector-indexing"
import { generateVectors, type PreparedIndexingWork } from "./indexing-generate"
import {
  failInterrupted,
  indexingScope,
  prepareMany,
  VectorIndexingDeferred,
} from "./indexing-shared"
import { storeVectorBatch } from "./indexing-store-batch"
import { waitOutPause } from "./rate-limit-pause"

/**
 * Membership was persisted by one projection commit; there is no fill timer or memory queue.
 *
 * Every delivery takes the members as they stand. Pending members are embedded in groups, ready
 * members are published together, and a member left running by an interrupted call fails without
 * repeating it. A deferral, from a rate limit or a budget, comes after publishing what is ready,
 * and the next delivery sends what is still pending as a group again.
 */
export async function processVectorBatch(
  runtime: SixbHostContext,
  materializer: OntologyMaterializerContract,
  batchId: string,
  batch: readonly VectorIndexingWork[],
  attempt: number,
  signal: AbortSignal
): Promise<void> {
  const interrupted = batch.filter((work) => work.status === "running")
  if (interrupted.length) await failInterrupted(runtime, interrupted)

  const pending = batch.filter((work) => work.status === "pending")
  const waiting = pending.length ? notYetDue(runtime, pending) : undefined
  const deferred =
    waiting ??
    (pending.length ? await generateBatch(runtime, batchId, pending, attempt, signal) : undefined)

  // A group that only waits has embedded nothing new to publish.
  const publishes = !waiting || batch.some((work) => work.status === "ready")
  const reference = publishes ? batch.find((work) => work.status !== "failed") : undefined
  if (reference) {
    const scope = await indexingScope(runtime, reference, batchId)
    await storeVectorBatch(runtime, materializer, batchId, scope, signal)
  }

  if (deferred) throw deferred
}

/** The deferral of pending members not due yet: their own wait, or their model's pause. */
function notYetDue(
  runtime: SixbHostContext,
  pending: readonly VectorIndexingWork[]
): VectorIndexingDeferred | undefined {
  const availableAt = pending.reduce(
    (latest, work) => (work.availableAt > latest ? work.availableAt : latest),
    ""
  )
  if (Date.parse(availableAt) > Date.now()) return new VectorIndexingDeferred(availableAt)
  return waitOutPause(runtime, pending[0]!)
}

/** Embeds pending members in provider-sized groups; returns the deferral that stopped it. */
async function generateBatch(
  runtime: SixbHostContext,
  batchId: string,
  pending: readonly VectorIndexingWork[],
  attempt: number,
  signal: AbortSignal
): Promise<VectorIndexingDeferred | undefined> {
  const entries = await prepareBatch(runtime, pending, signal)
  const first = entries[0]
  if (!first) return undefined

  assertCompatibleEntries(entries, first.work)
  const scope = await indexingScope(runtime, first.work, batchId)

  const groups = [...partition(entries, getBatchLimits(runtime, first.work))]
  for (const [index, group] of groups.entries()) {
    const unsent = groups.slice(index + 1).flatMap((later) => later.map(({ work }) => work))
    try {
      if (await generateVectors(runtime, group, scope, attempt, signal, unsent)) return undefined
    } catch (error) {
      if (error instanceof VectorIndexingDeferred) return error
      throw error
    }
  }
  return undefined
}

async function prepareBatch(
  runtime: SixbHostContext,
  batch: readonly VectorIndexingWork[],
  signal: AbortSignal
): Promise<PreparedIndexingWork[]> {
  signal.throwIfAborted()
  const inputs = await prepareMany(runtime, batch)
  const entries: PreparedIndexingWork[] = []

  for (const [index, work] of batch.entries()) {
    const input = inputs[index]
    if (input) {
      entries.push({ work, input })
    } else {
      await runtime.storage.ontology.vectorIndexing!.remove({
        projectId: runtime.projectId,
        id: work.id,
      })
    }
  }

  return entries
}

function getBatchLimits(
  runtime: SixbHostContext,
  work: VectorIndexingWork
): EmbeddingBatchLimits | undefined {
  const profile = runtime.ontology.resolveObjectType(work.ref.objectTypeId).search!.vectors![
    work.profile
  ]!

  return runtime.embeddingModels?.getByRef({
    provider: profile.model.providerId,
    modelId: profile.model.modelId,
  })?.model.batching
}

/** Do not mix commits or configurations, even with malformed storage membership. */
function assertCompatibleEntries(
  entries: readonly PreparedIndexingWork[],
  reference: VectorIndexingWork
): void {
  const incompatible = entries.some(
    ({ work }) =>
      work.sourceCommitId !== reference.sourceCommitId ||
      work.ref.objectTypeId !== reference.ref.objectTypeId ||
      work.profile !== reference.profile ||
      work.configuration !== reference.configuration
  )

  if (incompatible) {
    throw new Error("[Sixb] Incompatible vector batch membership.")
  }
}

/**
 * Split an already durable, bounded page; never wait for more work or truncate input. Without the
 * provider's bounds, each text is sent alone.
 */
function* partition(
  entries: readonly PreparedIndexingWork[],
  limits: EmbeddingBatchLimits | undefined
) {
  if (!limits) {
    for (const entry of entries) yield [entry]
    return
  }

  let group: PreparedIndexingWork[] = []
  let bytes = 0

  for (const entry of entries) {
    const size = Buffer.byteLength(entry.input.text)
    const exceedsGroupLimit =
      group.length >= limits.maxInputs ||
      bytes + size > limits.maxTotalInputBytes ||
      size > limits.maxInputBytes

    if (group.length > 0 && exceedsGroupLimit) {
      yield group
      group = []
      bytes = 0
    }

    if (size > limits.maxInputBytes || size > limits.maxTotalInputBytes) {
      yield [entry]
      continue
    }

    group.push(entry)
    bytes += size
  }

  if (group.length > 0) yield group
}
