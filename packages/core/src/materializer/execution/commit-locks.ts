import type {
  OntologyEditOperation,
  OntologyObjectRef,
  TelemetryPointWrite,
} from "../../materialization/model"
import type { OntologyRegistry } from "../../ontology"
import type { ProjectionDefinition } from "../../projections/types"
import type {
  LockMaterializationInput,
  MaterializationCasState,
  MaterializationObjectLocks,
  MaterializationTypeLocks,
} from "../../storage/ontology"
import { buildEditReadSet } from "../edits/read-set"
import type { normalizeOntologyEditCommit } from "../shared/normalize"

/**
 * What each commit locks before it reads (`lock` on `OntologyMaterializationStorage`). An edit or a
 * telemetry append names its objects, and shares their types with other commits. A replacement
 * decides every object or link of its source, so it takes their types alone.
 */

type NormalizedEditCommit = ReturnType<typeof normalizeOntologyEditCommit>

type SourceProjectionDefinition = Exclude<
  ProjectionDefinition,
  { readonly _tag: "TelemetryProjectionDefinition" }
>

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
  const named = operations.flatMap(({ kind, ref }) => ("source" in ref ? [] : [{ kind, ref }]))

  return {
    exists: existenceOnly,
    writes: [...objects.filter((ref) => !onlyExist.has(ref)), ...alsoWritten],
    creates: named
      .filter(({ kind }) => kind !== "object.patch" && kind !== "object.delete")
      .map(({ ref }) => ref),
    deletes: named.filter(({ kind }) => kind === "object.delete").map(({ ref }) => ref),
  }
}

/** The types a replacement decides, and those its links reach. */
export function replacementTypeLocks(
  ontology: OntologyRegistry,
  definition: SourceProjectionDefinition
): MaterializationTypeLocks {
  if (definition._tag === "LinkProjectionDefinition") {
    return {
      objects: [],
      links: [definition.sourceObjectTypeId, definition.targetObjectTypeId],
    }
  }

  return {
    objects: [definition.objectTypeId],
    links: [...linkedTypes(ontology, definition.objectTypeId)],
  }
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
