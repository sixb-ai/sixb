import type { OntologyLinkRef, OntologyObjectRef } from "../../materialization/model"
import { objectRefKey } from "../../materialization/refs"
import type {
  ExactUniqueValueWrite,
  IncidentLinkKind,
  IncidentLinkPage,
  MaterializationLinkScopeState,
  MaterializationLinkState,
  MaterializationObjectState,
  MaterializationSession,
  MaterializationStatePage,
  MaterializationStateRequestChunk,
  OntologyMaterializationStorage,
  StoredTelemetryPoint,
} from "../../storage/ontology"
import type { MaterializerContext } from "../context"

interface MutableStatePage {
  objects: MaterializationObjectState[]
  links: MaterializationLinkState[]
  linkScopes: MaterializationLinkScopeState[]
  points: StoredTelemetryPoint[]
  uniqueHolders: ExactUniqueValueWrite[]
}

/**
 * Pages of the links around some objects, for a commit that holds the objects: see
 * `incidentLinks` on the state request for how to read them.
 */
export async function* incidentLinkPages(
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  input: {
    readonly kind: IncidentLinkKind
    readonly objects: readonly OntologyObjectRef[]
    readonly limit: number
  }
): AsyncIterable<readonly OntologyLinkRef[]> {
  let { objects } = input
  let after: OntologyLinkRef | null = null

  while (objects.length > 0) {
    const page: IncidentLinkPage = await storage.listIncidentLinks({
      session,
      kind: input.kind,
      objects,
      after,
      limit: input.limit,
    })
    if (page.links.length > 0) yield page.links
    if (!page.next) return

    objects = objects.slice(page.next.object)
    after = page.next.after
  }
}

export async function* oneStateRequest(
  request: MaterializationStateRequestChunk
): AsyncIterable<MaterializationStateRequestChunk> {
  yield request
}

export async function loadState(
  context: Pick<MaterializerContext, "batching">,
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  request: MaterializationStateRequestChunk
): Promise<Required<MaterializationStatePage>> {
  const result: MutableStatePage = {
    objects: [],
    links: [],
    linkScopes: [],
    points: [],
    uniqueHolders: [],
  }
  for await (const page of storage.streamState({
    session,
    requests: oneStateRequest(request),
    pageRows: context.batching.statePageRows,
  })) {
    result.objects.push(...page.objects)
    result.links.push(...page.links)
    result.linkScopes.push(...page.linkScopes)
    result.points.push(...page.points)
    result.uniqueHolders.push(...(page.uniqueHolders ?? []))
  }
  return result
}

/**
 * Whether the ends of links the commit did not read yet exist, by object key. A link that goes with
 * one end goes whatever the other is, so neither is read, nor locked.
 */
export async function readFarEnds(
  context: Pick<MaterializerContext, "batching">,
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  links: readonly MaterializationLinkState[],
  known: ReadonlyMap<string, boolean>
): Promise<ReadonlyMap<string, boolean>> {
  const missing = new Map<string, OntologyObjectRef>()
  for (const { ref } of links) {
    const ends = [ref.source, ref.target].map((end) => [objectRefKey(end), end] as const)
    if (ends.some(([key]) => known.get(key) === false)) continue
    for (const [key, end] of ends) if (!known.has(key)) missing.set(key, end)
  }
  if (missing.size === 0) return new Map()

  const objects = [...missing.values()]
  const state = await loadState(context, storage, session, {
    objects,
    existenceOnly: objects,
    links: [],
    linkScopes: [],
    points: [],
  })
  return new Map(state.objects.map(({ ref, effective }) => [objectRefKey(ref), effective !== null]))
}

/**
 * Holds the absence of objects a commit was to create and leaves absent, as an operation it refused
 * or a root it left out. Locked as their creator, it would let another create them beside it, and
 * what it decided from their absence, their links above all, would not hold. Reading them again for
 * their existence alone says that it relies on it: one created since starts the commit again.
 */
export async function holdLeftAbsent(
  context: Pick<MaterializerContext, "batching">,
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  refs: readonly OntologyObjectRef[]
): Promise<void> {
  if (refs.length === 0) return

  await loadState(context, storage, session, {
    objects: refs,
    existenceOnly: refs,
    links: [],
    linkScopes: [],
    points: [],
  })
}
