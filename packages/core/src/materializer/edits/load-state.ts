import type { OntologyObjectRef } from "../../materialization/model"
import { linkRefKey, objectRefKey } from "../../materialization/refs"
import type { OntologyRegistry } from "../../ontology"
import type {
  IncidentLinkKind,
  MaterializationLinkState,
  MaterializationSession,
  MaterializationStateRequestChunk,
  OntologyMaterializationStorage,
} from "../../storage/ontology"
import type { MaterializerContext } from "../context"
import { incidentLinkPages, loadState, oneStateRequest } from "../effective/load-state"
import { resolveEffectiveLinkSlotMember, usableLinkSlotOverride } from "../effective/resolve"
import { buildEditReadSet, isKnownLinkRef, linkCardinality } from "./read-set"
import { WorkingUniqueValues } from "./unique-values"
import {
  distinctCardinalityOneScopes,
  type EditWorkingState,
  type LoadingEditWorkingState,
  mergeWorkingState,
  resolveLinkEdge,
  resolveObject,
  workingLinkEdgeFromState,
} from "./working-state"

export async function loadEditWorkingState(
  context: MaterializerContext,
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  operations: Parameters<typeof buildEditReadSet>[1],
  /** Continue mode checks unique values per item; storage checks an atomic commit as a whole. */
  options: { readonly checkUniqueValuesPerItem: boolean }
): Promise<EditWorkingState> {
  const state: LoadingEditWorkingState = {
    objects: new Map(),
    links: {
      edges: new Map(),
      slots: new Map(),
    },
  }
  const readSet = buildEditReadSet(context.ontology, operations)
  const explicitLinkKeys = new Set(readSet.links.map(linkRefKey))
  const incidentLinks = new Map<string, MaterializationLinkState>()
  const loadedState: LoadingEditWorkingState = {
    objects: state.objects,
    links: {
      edges: new Map(),
      slots: state.links.slots,
    },
  }
  const revivingObjects = new Set(
    operations.filter(isRevivingObjectOperation).map((operation) => objectRefKey(operation.ref))
  )

  async function read(request: MaterializationStateRequestChunk): Promise<void> {
    for await (const page of storage.streamState({
      session,
      requests: oneStateRequest(request),
      pageRows: context.batching.statePageRows,
    })) {
      mergeWorkingState(context.ontology, loadedState, page)
      for (const link of page.links) {
        const key = linkRefKey(link.ref)
        if (
          linkCardinality(context.ontology, link.ref) !== "one" &&
          explicitLinkKeys.has(key) &&
          !state.links.edges.has(key)
        ) {
          state.links.edges.set(key, workingLinkEdgeFromState(link))
        }
        if (request.incidentLinks) incidentLinks.set(key, link)
      }
    }
  }

  async function readIncident(
    kind: IncidentLinkKind,
    objects: readonly OntologyObjectRef[]
  ): Promise<void> {
    for await (const links of incidentLinkPages(context, storage, session, { kind, objects })) {
      await read({ objects: [], links: [], linkScopes: [], points: [], incidentLinks: links })
    }
  }

  await read(readSet)
  await readIncident("effective", existingObjects(operations, state.objects))
  await readIncident("asserted", appearingObjects(operations, state.objects))

  await mergeMissingLinkSlotEndpoints(context, storage, session, state)

  await mergeIncidentState(
    context,
    storage,
    session,
    state,
    [...incidentLinks.values()],
    revivingObjects
  )

  const uniqueValues = options.checkUniqueValuesPerItem
    ? await WorkingUniqueValues.load(context, storage, session, operations, state.objects)
    : WorkingUniqueValues.untracked(context.ontology)
  return { ...state, uniqueValues }
}

/**
 * The deleted objects that exist, whose links go with them. A link that something asserts and that
 * does not exist lacks its other end, or an edit hides it: it stays so whatever becomes of this one.
 */
function existingObjects(
  operations: Parameters<typeof buildEditReadSet>[1],
  objects: LoadingEditWorkingState["objects"]
): OntologyObjectRef[] {
  const deleted = operations.flatMap((operation) =>
    operation.kind === "object.delete" ? [operation.ref] : []
  )
  return distinctObjects(deleted).filter((ref) => objects.get(objectRefKey(ref))?.before)
}

/**
 * The objects created, upserted or restored that do not exist yet. An operation on one that exists
 * changes no link, so it neither reads its links nor holds the objects they belong to.
 */
function appearingObjects(
  operations: Parameters<typeof buildEditReadSet>[1],
  objects: LoadingEditWorkingState["objects"]
): OntologyObjectRef[] {
  const revived = operations.filter(isRevivingObjectOperation).map(({ ref }) => ref)
  return distinctObjects(revived).filter((ref) => objects.get(objectRefKey(ref))?.before === null)
}

function distinctObjects(refs: readonly OntologyObjectRef[]): OntologyObjectRef[] {
  return [...new Map(refs.map((ref) => [objectRefKey(ref), ref])).values()]
}

/**
 * Those that still don't exist once the operations applied: one was refused, or deleted what
 * another created. The edit read their links as those of missing objects.
 */
export function leftAbsent(
  ontology: OntologyRegistry,
  operations: Parameters<typeof buildEditReadSet>[1],
  objects: EditWorkingState["objects"]
): OntologyObjectRef[] {
  return appearingObjects(operations, objects).filter(
    (ref) => !resolveObject(ontology, objects.get(objectRefKey(ref))!)
  )
}

function isRevivingObjectOperation(
  operation: Parameters<typeof buildEditReadSet>[1][number]
): operation is Extract<
  Parameters<typeof buildEditReadSet>[1][number],
  { readonly kind: "object.create" | "object.upsert" | "object.restore" }
> {
  return (
    operation.kind === "object.create" ||
    operation.kind === "object.upsert" ||
    operation.kind === "object.restore"
  )
}

async function mergeIncidentState(
  context: MaterializerContext,
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  state: LoadingEditWorkingState,
  incidentStates: readonly MaterializationLinkState[],
  revivingObjects: ReadonlySet<string>
): Promise<void> {
  const knownIncidentStates = incidentStates.filter((link) =>
    isKnownLinkRef(context.ontology, link.ref)
  )
  await mergeMissingEndpoints(
    context,
    storage,
    session,
    state,
    knownIncidentStates.map(({ ref }) => ({ source: ref.source, targets: [ref.target] }))
  )

  const relevantStates = knownIncidentStates.filter((link) => {
    if (link.effective) return true
    if (
      revivingObjects.has(objectRefKey(link.ref.source)) ||
      revivingObjects.has(objectRefKey(link.ref.target))
    ) {
      return true
    }
    if (linkCardinality(context.ontology, link.ref) === "one") {
      return Boolean(
        resolveEffectiveLinkSlotMember({
          ref: link.ref,
          source: link.source,
          override: usableLinkSlotOverride(link.slotOverride),
          endpointExists: (ref) => {
            const object = state.objects.get(objectRefKey(ref))
            return Boolean(object && resolveObject(context.ontology, object))
          },
        })
      )
    }
    return Boolean(resolveLinkEdge(context.ontology, workingLinkEdgeFromState(link), state.objects))
  })
  const missingScopes = distinctCardinalityOneScopes(
    context.ontology,
    relevantStates,
    state.links.slots
  )
  if (missingScopes.length > 0) {
    await mergeLoadedState(context, storage, session, state, {
      objects: [],
      links: [],
      linkScopes: missingScopes,
      points: [],
    })
  }

  await mergeMissingLinkSlotEndpoints(context, storage, session, state)

  for (const link of relevantStates) {
    if (linkCardinality(context.ontology, link.ref) === "one") continue
    const key = linkRefKey(link.ref)
    if (state.links.edges.has(key)) continue
    state.links.edges.set(key, workingLinkEdgeFromState(link))
  }
  context.observeCoreBuffer?.(
    "edits.incident-links",
    state.links.edges.size + state.links.slots.size
  )
}

async function mergeMissingLinkSlotEndpoints(
  context: MaterializerContext,
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  state: LoadingEditWorkingState
): Promise<void> {
  await mergeMissingEndpoints(
    context,
    storage,
    session,
    state,
    [...state.links.slots.values()].map((working) => ({
      source: working.ref.source,
      targets: [
        working.source?.assertion.ref.target,
        working.override?.target,
        working.before?.ref.target,
      ],
    }))
  )
}

/**
 * Loads the endpoints not loaded yet of links this edit may change: their sources, which own
 * them, and their targets, read only for their existence.
 */
async function mergeMissingEndpoints(
  context: MaterializerContext,
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  state: LoadingEditWorkingState,
  links: readonly {
    readonly source: OntologyObjectRef
    readonly targets: readonly (OntologyObjectRef | undefined)[]
  }[]
): Promise<void> {
  const missing = new Map<string, OntologyObjectRef>()
  const sources = new Set<string>()
  for (const { source, targets } of links) {
    sources.add(objectRefKey(source))
    for (const ref of [source, ...targets]) {
      if (ref && !state.objects.has(objectRefKey(ref))) missing.set(objectRefKey(ref), ref)
    }
  }
  if (missing.size === 0) return

  await mergeLoadedState(context, storage, session, state, {
    objects: [...missing.values()],
    existenceOnly: [...missing].filter(([key]) => !sources.has(key)).map(([, ref]) => ref),
    links: [],
    linkScopes: [],
    points: [],
  })
}

async function mergeLoadedState(
  context: MaterializerContext,
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  state: LoadingEditWorkingState,
  request: MaterializationStateRequestChunk
): Promise<void> {
  const loaded = await loadState(context, storage, session, request)
  mergeWorkingState(context.ontology, state, loaded)
}
