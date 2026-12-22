import type { OntologyObjectRef } from "../../materialization/model"
import { objectRefKey } from "../../materialization/refs"
import type { OntologyRegistry } from "../../ontology"
import type {
  MaterializationSession,
  MaterializationStateRequestChunk,
  OntologyMaterializationStorage,
} from "../../storage/ontology"
import type { MaterializerContext } from "../context"
import { loadState } from "../effective/load-state"
import { buildEditReadSet } from "./read-set"
import { WorkingUniqueValues } from "./unique-values"
import {
  type EditWorkingState,
  type LoadingEditWorkingState,
  mergeWorkingState,
  resolveObject,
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
  const named = buildEditReadSet(context.ontology, operations)
  await mergeLoadedState(context, storage, session, state, named)
  await mergeSlotTargets(context, storage, session, state)

  const uniqueValues = options.checkUniqueValuesPerItem
    ? await WorkingUniqueValues.load(context, storage, session, operations, state.objects)
    : WorkingUniqueValues.untracked(context.ontology)
  return { ...state, uniqueValues }
}

/**
 * The objects created, upserted or restored that did not exist and still don't once the operations
 * applied: one was refused, or deleted what another created.
 */
export function leftAbsent(
  ontology: OntologyRegistry,
  operations: Parameters<typeof buildEditReadSet>[1],
  objects: EditWorkingState["objects"]
): OntologyObjectRef[] {
  const revived = operations.filter(isRevivingObjectOperation)
  const keys = new Set(revived.map(({ ref }) => objectRefKey(ref)))
  return [...keys].flatMap((key) => {
    const working = objects.get(key)
    if (!working || working.before || resolveObject(ontology, working)) return []
    return [working.ref]
  })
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

/**
 * Loads the targets the slots choose between and no operation names, read only for their existence.
 * Their sources are loaded: the operations name them.
 */
async function mergeSlotTargets(
  context: MaterializerContext,
  storage: OntologyMaterializationStorage,
  session: MaterializationSession,
  state: LoadingEditWorkingState
): Promise<void> {
  const missing = new Map<string, OntologyObjectRef>()
  for (const { source, override, before } of state.links.slots.values()) {
    for (const ref of [source?.assertion.ref.target, override?.target, before?.ref.target]) {
      if (ref && !state.objects.has(objectRefKey(ref))) missing.set(objectRefKey(ref), ref)
    }
  }
  if (missing.size === 0) return

  const targets = [...missing.values()]
  await mergeLoadedState(context, storage, session, state, {
    objects: targets,
    existenceOnly: targets,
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
