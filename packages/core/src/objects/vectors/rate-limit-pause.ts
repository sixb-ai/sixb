import type { SixbFailure } from "../../errors/types"
import type { SixbHostContext } from "../../runtime/types"
import type {
  VectorIndexingFailureCode,
  VectorIndexingWork,
} from "../../storage/ontology/vector-indexing"
import { VectorIndexingDeferred } from "./indexing-shared"

/** How long a provider may keep refusing a row before it fails, visibly, as rate limited. */
export const RATE_LIMIT_DEADLINE_MS = 24 * 60 * 60_000

type Refusal = SixbFailure<VectorIndexingFailureCode>

interface Pause {
  readonly until: number
  readonly refusal: Refusal
}

/**
 * A provider's 429 means its limit is spent for every group, not only the one refused. Until the
 * refused group is due again, the other groups this process would send to the same model wait
 * instead: no claim, no admission and no call the provider would refuse. Each process learns of a
 * limit from its own refusal, so the pause stays in memory.
 */
const pauses = new WeakMap<object, Map<string, Pause>>()

export function pauseModel(
  runtime: SixbHostContext,
  work: VectorIndexingWork,
  until: string,
  refusal: Refusal
): void {
  const models = pauses.get(runtime.storage) ?? new Map<string, Pause>()
  pauses.set(runtime.storage, models)

  const key = modelKey(runtime, work)
  const paused = models.get(key)
  if (!paused || paused.until < Date.parse(until)) {
    models.set(key, { until: Date.parse(until), refusal })
  }
}

/**
 * Holds pending work back while its model is paused, jittered per group. The work waits as if
 * refused itself: the first wait records the refusal on its rows, so a limit that lasts a day
 * reaches every group's deadline. Past it, the work goes out, to fail if the provider still
 * refuses it.
 */
export async function waitOutPause(
  runtime: SixbHostContext,
  works: readonly VectorIndexingWork[]
): Promise<VectorIndexingDeferred | undefined> {
  const paused = pauses.get(runtime.storage)?.get(modelKey(runtime, works[0]!))
  const now = Date.now()
  if (!paused || paused.until <= now) return undefined

  const since = Math.min(
    ...works.map((work) => firstRefusedAt(work) ?? Date.parse(paused.refusal.at))
  )
  if (now - since >= RATE_LIMIT_DEADLINE_MS) return undefined

  const availableAt = new Date(
    paused.until + (paused.until - now) * (Math.random() / 2)
  ).toISOString()

  if (works.some((work) => firstRefusedAt(work) === undefined)) {
    await runtime.storage.ontology.vectorIndexing!.updateBatch({
      projectId: runtime.projectId,
      updates: works.map((work) => ({
        id: work.id,
        expectedStatus: "pending",
        status: "pending",
        availableAt,
        error: { ...paused.refusal, at: new Date(since).toISOString() },
      })),
    })
  }
  return new VectorIndexingDeferred(availableAt)
}

/** When the provider first refused the work, if it is waiting out a rate limit. */
export function firstRefusedAt(work: VectorIndexingWork): number | undefined {
  return work.error?.code === "vector.rate_limited" ? Date.parse(work.error.at) : undefined
}

function modelKey(runtime: SixbHostContext, work: VectorIndexingWork): string {
  const profile = runtime.ontology.getObjectTypeById(work.ref.objectTypeId)?.search?.vectors?.[
    work.profile
  ]
  return profile ? `${profile.model.providerId}/${profile.model.modelId}` : work.configuration
}
