import type {
  OntologyEditOperation,
  OntologyLinkRef,
  OntologyObjectRef,
  ProjectionEntityRef,
  ProjectionSourceEntry,
  TelemetryPointWrite,
} from "../../materialization/model"
import { objectRefKey } from "../../materialization/refs"
import type { OntologyRegistry } from "../../ontology"
import type {
  LockMaterializationInput,
  MaterializationCasState,
  MaterializationObjectLocks,
  MaterializationTypeLocks,
} from "../../storage/ontology"
import { buildEditReadSet } from "../edits/read-set"
import type { normalizeOntologyEditCommit } from "../shared/normalize"

/**
 * What each commit locks before it reads (`lock` on `OntologyMaterializationStorage`): the objects
 * it names, and their types, which it shares with the other commits.
 */

type NormalizedEditCommit = ReturnType<typeof normalizeOntologyEditCommit>

/** What an edit locks: all it names, what it only expects included. */
export function editLocks(
  ontology: OntologyRegistry,
  input: NormalizedEditCommit,
  expected: Pick<MaterializationCasState, "objects" | "links" | "linkScopes">,
  alone: boolean
): Omit<LockMaterializationInput, "header"> {
  const vectorWrites = input.mode === "atomic" ? (input.vectorWrites ?? []) : []
  const vectorObjects = vectorWrites.map((write) => write.input.ref)
  const freeValues = input.mode === "atomic" ? (input.expectedUnclaimedValues ?? []) : []

  const types = editTypeLocks(ontology, input.operations, {
    objects: [...expected.objects.map(({ ref }) => ref), ...vectorObjects, ...freeValues],
    linkSources: [
      ...expected.links.map(({ ref }) => ref.source),
      ...expected.linkScopes.map(({ source }) => source),
    ],
  })
  return {
    types: alone ? wholeTypes(types) : types,
    alone,
    objects: editObjectLocks(ontology, input.operations, vectorObjects),
    freeValues,
  }
}

/** What an append locks: the objects its readings belong to. */
export function telemetryLocks(
  points: readonly TelemetryPointWrite[],
  alone: boolean
): Omit<LockMaterializationInput, "header"> {
  const objects = points.map((point) => point.series.object)
  const types = { objects: [...new Set(objects.map((ref) => ref.objectTypeId))], links: [] }

  return { types: alone ? wholeTypes(types) : types, alone, objects: { writes: objects } }
}

/**
 * Each type in both families, for an attempt nothing may overtake. A patch and a commit of links
 * hold different families of one type, yet lock the same objects, and could still deadlock.
 */
function wholeTypes(types: MaterializationTypeLocks): MaterializationTypeLocks {
  const all = [...new Set([...types.objects, ...types.links])]
  return { objects: all, links: all }
}

function editTypeLocks(
  ontology: OntologyRegistry,
  operations: readonly OntologyEditOperation[],
  alsoNamed: {
    readonly objects: readonly { readonly objectTypeId: string }[]
    readonly linkSources: readonly OntologyObjectRef[]
  }
): MaterializationTypeLocks {
  const objects = new Set(alsoNamed.objects.map((ref) => ref.objectTypeId))
  const links = new Set(alsoNamed.linkSources.map((ref) => ref.objectTypeId))

  for (const { kind, ref } of operations) {
    if ("source" in ref) {
      links.add(ref.source.objectTypeId)
      links.add(ref.target.objectTypeId)
      continue
    }

    objects.add(ref.objectTypeId)
    // An object that appears or disappears brings or takes its links, in both directions.
    if (kind !== "object.patch") {
      for (const typeId of linkedTypes(ontology, ref.objectTypeId)) links.add(typeId)
    }
  }

  return { objects: [...objects], links: [...links] }
}

/** The objects an edit may create, delete or write, and those it only links to. */
function editObjectLocks(
  ontology: OntologyRegistry,
  operations: readonly OntologyEditOperation[],
  alsoWritten: readonly OntologyObjectRef[]
): MaterializationObjectLocks {
  const { objects, existenceOnly = [] } = buildEditReadSet(ontology, operations)
  const onlyExist = new Set(existenceOnly)
  const named = (...kinds: readonly OntologyEditOperation["kind"][]): OntologyObjectRef[] =>
    operations.flatMap(({ kind, ref }) => ("source" in ref || !kinds.includes(kind) ? [] : [ref]))

  const creates = named("object.create", "object.upsert")
  const deletes = named("object.delete")
  const deleted = new Set(deletes.map(objectRefKey))

  return {
    exists: existenceOnly,
    writes: [...objects.filter((ref) => !onlyExist.has(ref)), ...alsoWritten],
    creates,
    // A restore brings back what a source still holds, and nothing otherwise. What the edit creates
    // and deletes ends absent, and the links the edit gave it wait for whoever creates it next.
    mayCreate: [
      ...named("object.restore"),
      ...creates.filter((ref) => deleted.has(objectRefKey(ref))),
    ],
    deletes,
  }
}

/** What a projection's chunk locks: the types and objects of its roots, and of their links. */
export function projectionLocks(
  ontology: OntologyRegistry,
  roots: {
    readonly asserted: readonly ProjectionSourceEntry[]
    readonly deleted: readonly ProjectionEntityRef[]
  },
  alone: boolean
): Omit<LockMaterializationInput, "header"> {
  const objects = new Set<string>()
  const links = new Set<string>()
  const creates: OntologyObjectRef[] = []
  const deletes: OntologyObjectRef[] = []
  const writes: OntologyObjectRef[] = []
  const exists: OntologyObjectRef[] = []

  const link = (ref: OntologyLinkRef): void => {
    writes.push(ref.source)
    exists.push(ref.target)
    links.add(ref.source.objectTypeId)
    links.add(ref.target.objectTypeId)
  }
  const object = (ref: OntologyObjectRef, use: OntologyObjectRef[]): void => {
    use.push(ref)
    if (objects.has(ref.objectTypeId)) return

    // An object that appears or disappears brings or takes its links, in both directions.
    objects.add(ref.objectTypeId)
    for (const typeId of linkedTypes(ontology, ref.objectTypeId)) links.add(typeId)
  }

  for (const { assertions } of roots.asserted) {
    for (const assertion of assertions) {
      if (assertion.kind === "object") object(assertion.ref, creates)
      else link(assertion.ref)
    }
  }
  for (const root of roots.deleted) {
    if (root.kind === "object") object(root.ref, deletes)
    else link(root.ref)
  }

  const types = { objects: [...objects], links: [...links] }
  return {
    types: alone ? wholeTypes(types) : types,
    alone,
    objects: { exists, writes, creates, deletes },
  }
}

/**
 * What a commit of the links around some objects locks before it reads which they are: their types.
 * It locks each link's ends as it reads its state.
 */
export function incidentLinkLocks(
  ontology: OntologyRegistry,
  objects: readonly OntologyObjectRef[],
  alone: boolean
): Omit<LockMaterializationInput, "header"> {
  const linked = objects.map((ref) => linkedTypes(ontology, ref.objectTypeId))
  const types = { objects: [], links: [...new Set(linked.flatMap((ids) => [...ids]))] }

  return { types: alone ? wholeTypes(types) : types, alone }
}

const linkedTypesByOntology = new WeakMap<OntologyRegistry, Map<string, ReadonlySet<string>>>()

/** This type and every type it may share a link with, as its source or as its target. */
function linkedTypes(ontology: OntologyRegistry, objectTypeId: string): ReadonlySet<string> {
  const known = linkedTypesByOntology.get(ontology) ?? new Map<string, ReadonlySet<string>>()
  linkedTypesByOntology.set(ontology, known)

  const cached = known.get(objectTypeId)
  if (cached) return cached

  const types = ontology.listObjectTypes()
  const own = types.find((type) => type.id === objectTypeId)
  const linked = new Set([objectTypeId])
  for (const type of types) {
    const links = own?.links.some((link) =>
      ontology.isValidLinkTarget(link.targetObjectTypeId, type.id)
    )
    const linkedFrom = type.links.some((link) =>
      ontology.isValidLinkTarget(link.targetObjectTypeId, objectTypeId)
    )
    if (links || linkedFrom) linked.add(type.id)
  }

  known.set(objectTypeId, linked)
  return linked
}
