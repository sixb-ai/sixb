import type { SixbHostContext } from "../../runtime/types"
import type { VectorIndexingWork } from "../../storage/ontology/vector-indexing"
import { VectorIndexingDeferred } from "./indexing-shared"

/** How long a provider may keep refusing work before it fails, visibly, as rate limited. */
export const RATE_LIMIT_DEADLINE_MS = 24 * 60 * 60_000
const REFUSAL_GAP_MS = 10 * 60_000

interface Pause {
  /** When the refused group is due again. */
  readonly until: number
  /** The first refusal since the model last accepted a call. */
  readonly since: number
}

/**
 * A provider's 429 means its limit is spent for every group, not only the one refused. Until the
 * refused group is due again, the other groups this process would send to the same model wait
 * instead: no claim, no admission, no write and no call the provider would refuse. Each process
 * learns of a limit from its own refusals, so the pause stays in memory.
 */
const pauses = new WeakMap<object, Map<string, Pause>>()

export function pauseModel(
  runtime: SixbHostContext,
  work: VectorIndexingWork,
  until: string,
  since: number
): void {
  const models = pauses.get(runtime.storage) ?? new Map<string, Pause>()
  pauses.set(runtime.storage, models)

  const key = modelKey(runtime, work)
  const paused = models.get(key)
  models.set(key, {
    until: Math.max(paused?.until ?? 0, Date.parse(until)),
    since: paused && continuesRefusals(paused.until) ? Math.min(paused.since, since) : since,
  })
}

/**
 * Whether a refusal now belongs to the run of refusals whose wait ended at `due`. Work held back
 * returns within minutes of its wait ending: a refusal long after that starts a new run, since
 * nothing was asked meanwhile.
 */
export function continuesRefusals(due: number): boolean {
  return Date.now() - due < REFUSAL_GAP_MS
}

/** The model accepted a call: its refusals are over. */
export function resumeModel(runtime: SixbHostContext, work: VectorIndexingWork): void {
  pauses.get(runtime.storage)?.delete(modelKey(runtime, work))
}

/**
 * When the model began refusing, if it has refused every call since. A limit that lasts a day
 * fails the work it holds back, including groups the pause kept from ever being sent.
 */
export function modelRefusedSince(
  runtime: SixbHostContext,
  work: VectorIndexingWork
): number | undefined {
  const paused = pauses.get(runtime.storage)?.get(modelKey(runtime, work))
  return paused && continuesRefusals(paused.until) ? paused.since : undefined
}

/**
 * Holds pending work back while its model is paused, jittered per group. Past the deadline it
 * goes out, to fail if the provider still refuses it.
 */
export function waitOutPause(
  runtime: SixbHostContext,
  work: VectorIndexingWork
): VectorIndexingDeferred | undefined {
  const paused = pauses.get(runtime.storage)?.get(modelKey(runtime, work))
  const now = Date.now()
  if (!paused || paused.until <= now || now - paused.since >= RATE_LIMIT_DEADLINE_MS)
    return undefined

  const jitter = (paused.until - now) * (Math.random() / 2)
  return new VectorIndexingDeferred(new Date(paused.until + jitter).toISOString())
}

function modelKey(runtime: SixbHostContext, work: VectorIndexingWork): string {
  const profile = runtime.ontology.getObjectTypeById(work.ref.objectTypeId)?.search?.vectors?.[
    work.profile
  ]
  return profile ? `${profile.model.providerId}/${profile.model.modelId}` : work.configuration
}
