import type { OntologyLinkRef, OntologyObjectRef } from "../../materialization/model"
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
  context: Pick<MaterializerContext, "batching">,
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  input: { readonly kind: IncidentLinkKind; readonly objects: readonly OntologyObjectRef[] }
): AsyncIterable<readonly OntologyLinkRef[]> {
  let { objects } = input
  let after: OntologyLinkRef | null = null

  while (objects.length > 0) {
    const page: IncidentLinkPage = await storage.listIncidentLinks({
      session,
      kind: input.kind,
      objects,
      after,
      limit: context.batching.statePageRows,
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
