import type { SixbHostContext } from "../../runtime/types"
import type { VectorIndexingWork } from "../../storage/ontology/vector-indexing"

/**
 * A provider's 429 means its limit is spent for every group, not only the one refused. Until the
 * refused group is due again, the other groups this process would send to the same model wait
 * instead: no claim, no admission and no call the provider would refuse. Each process learns of a
 * limit from its own refusal, so the pause stays in memory.
 */
const pauses = new WeakMap<object, Map<string, number>>()

export function pauseModel(
  runtime: SixbHostContext,
  work: VectorIndexingWork,
  until: string
): void {
  const models = pauses.get(runtime.storage) ?? new Map<string, number>()
  pauses.set(runtime.storage, models)

  const key = modelKey(runtime, work)
  models.set(key, Math.max(models.get(key) ?? 0, Date.parse(until)))
}

/** When the work's model may be called again, if a refusal paused it; jittered per group. */
export function modelPausedUntil(
  runtime: SixbHostContext,
  work: VectorIndexingWork
): string | undefined {
  const until = pauses.get(runtime.storage)?.get(modelKey(runtime, work))
  const now = Date.now()
  if (until === undefined || until <= now) return undefined

  return new Date(until + (until - now) * (Math.random() / 2)).toISOString()
}

function modelKey(runtime: SixbHostContext, work: VectorIndexingWork): string {
  const profile = runtime.ontology.getObjectTypeById(work.ref.objectTypeId)?.search?.vectors?.[
    work.profile
  ]
  return profile ? `${profile.model.providerId}/${profile.model.modelId}` : work.configuration
}
