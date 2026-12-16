import type { OntologyMaterializerContract } from "../../materializer/materializer"
import type { SixbHostContext } from "../../runtime/types"
import { generateVectors } from "./indexing-generate"
import {
  failInterrupted,
  indexingScope,
  prepare,
  storeVector,
  VectorIndexingDeferred,
} from "./indexing-shared"
import { modelPausedUntil } from "./rate-limit-pause"

export async function processVector(
  runtime: SixbHostContext,
  materializer: OntologyMaterializerContract,
  id: string,
  attempt: number,
  signal: AbortSignal
): Promise<void> {
  const indexing = runtime.storage.ontology.vectorIndexing
  if (!indexing) throw new Error("[Sixb] Storage does not support automatic vector indexing.")
  const projectId = runtime.projectId
  const work = await indexing.get({ projectId, id })
  if (!work || work.status === "failed") return
  if (work.status === "running") {
    await failInterrupted(runtime, [work])
    return
  }
  if (Date.parse(work.availableAt) > Date.now()) throw new VectorIndexingDeferred(work.availableAt)
  const paused = work.status === "pending" ? modelPausedUntil(runtime, work) : undefined
  if (paused) throw new VectorIndexingDeferred(paused)
  const prepared = await prepare(runtime, work)
  if (!prepared) {
    await indexing.remove({ projectId, id })
    return
  }
  const scope = await indexingScope(runtime, work, work.batchId ?? work.id)
  if (work.status === "ready") {
    await storeVector(runtime, materializer, work, scope, signal)
    return
  }
  await generateVectors(runtime, [{ work, input: prepared }], scope, attempt, signal)
  const ready = await indexing.get({ projectId, id })
  if (ready?.status === "ready") await storeVector(runtime, materializer, ready, scope, signal)
}
