import { compareStrings, getInvalidJsonValueReason } from "../../json"
import type { ObjectQueryPredicate, QueryScalarKind } from "../../objects/query"
import { isReaderPlaceholder } from "../../objects/query/reader-binding"
import { type GroupRef, isGroupRef } from "../../ontology/group-ref"
import type { UserRef } from "../../ontology/user-ref"
import type {
  CompiledConditionalObjectReadScope,
  CompiledObjectReadObjectSelection,
  CompiledObjectReadRoot,
  CompiledObjectReadStep,
  CompiledSelectedObjectReadScope,
  ConditionalObjectReadScope,
  ObjectReadCondition,
  ObjectReadLinkDefinitionSelection,
  ObjectReadLinkSelection,
  ObjectReadNode,
  ObjectReadObjectSelection,
  ObjectReadRoot,
  ObjectReadVisibility,
  ObjectVisibilityKeys,
  SelectedObjectReadScope,
} from "./types"

/** Admission bounds applied before a raw selection is normalized or allocated by a provider. */
export const OBJECT_READ_SCOPE_LIMITS = Object.freeze({
  maxDepth: 32,
  maxNodes: 512,
  maxObjectSelections: 4_096,
  maxSteps: 2_048,
  maxPropertyOccurrences: 16_384,
  maxIdentifierCharacters: 1_000_000,
})

/**
 * Validate, detach, normalize, and flatten a finite selection exactly once.
 *
 * Every path occurrence receives its own node id. Reusing only `(sourceType, linkId)` would lose
 * provenance and let an object reached through one branch borrow nested authority from another.
 */
export function compileSelectedObjectReadScope(
  rawScope: SelectedObjectReadScope
): CompiledSelectedObjectReadScope {
  const scope = captureSelectedObjectReadScope(rawScope)
  if (!isRecord(scope) || scope.kind !== "selected" || !Array.isArray(scope.roots)) {
    throw invalidScope("scope must be a selected scope with a roots array")
  }

  const roots: CompiledObjectReadRoot[] = []
  const objects: CompiledObjectReadObjectSelection[] = []
  const steps: CompiledObjectReadStep[] = []
  const visiting = new Set<object>()
  let nextNodeId = 0
  let concreteStepCount = 0
  let objectSelectionCount = 0
  let propertyOccurrenceCount = 0
  let identifierCharacterCount = 0
  let compiledPropertyOccurrenceCount = 0
  let compiledIdentifierCharacterCount = 0

  const addIdentifier = (value: unknown, path: string): string => {
    const identifier = nonEmptyString(value, path)
    identifierCharacterCount += identifier.length
    if (identifierCharacterCount > OBJECT_READ_SCOPE_LIMITS.maxIdentifierCharacters) {
      throw invalidScope(
        `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxIdentifierCharacters} identifier characters`
      )
    }
    return identifier
  }

  const addPropertyOccurrences = (count: number): void => {
    propertyOccurrenceCount += count
    if (propertyOccurrenceCount > OBJECT_READ_SCOPE_LIMITS.maxPropertyOccurrences) {
      throw invalidScope(
        `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxPropertyOccurrences} selected property occurrences`
      )
    }
  }

  const addCompiledPropertyOccurrences = (count: number): void => {
    compiledPropertyOccurrenceCount += count
    if (compiledPropertyOccurrenceCount > OBJECT_READ_SCOPE_LIMITS.maxPropertyOccurrences) {
      throw invalidScope(
        `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxPropertyOccurrences} selected property occurrences after compilation`
      )
    }
  }

  const addCompiledIdentifierCharacters = (count: number): void => {
    compiledIdentifierCharacterCount += count
    if (compiledIdentifierCharacterCount > OBJECT_READ_SCOPE_LIMITS.maxIdentifierCharacters) {
      throw invalidScope(
        `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxIdentifierCharacters} identifier characters after compilation`
      )
    }
  }

  const visitNode = (node: ObjectReadNode, path: string, depth: number): number => {
    if (!isRecord(node) || !Array.isArray(node.objects) || !Array.isArray(node.links)) {
      throw invalidScope(`${path} must contain object and link selections`)
    }
    if (depth > OBJECT_READ_SCOPE_LIMITS.maxDepth) {
      throw invalidScope(
        `${path} exceeds the maximum link depth of ${OBJECT_READ_SCOPE_LIMITS.maxDepth}`
      )
    }
    if (nextNodeId >= OBJECT_READ_SCOPE_LIMITS.maxNodes) {
      throw invalidScope(
        `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxNodes} selection nodes`
      )
    }
    if (visiting.has(node)) throw invalidScope(`${path} contains a cyclic selection node`)
    visiting.add(node)

    const nodeId = nextNodeId++
    try {
      objectSelectionCount += node.objects.length
      if (objectSelectionCount > OBJECT_READ_SCOPE_LIMITS.maxObjectSelections) {
        throw invalidScope(
          `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxObjectSelections} object selections`
        )
      }

      for (const [objectIndex, object] of node.objects.entries()) {
        const objectPath = `${path}.objects[${objectIndex}]`
        if (!isRecord(object) || !Array.isArray(object.propertyIds)) {
          throw invalidScope(`${objectPath} must contain an object type and property ids`)
        }
        addIdentifier(object.objectTypeId, `${objectPath}.objectTypeId`)
        addPropertyOccurrences(object.propertyIds.length)
        for (const [propertyIndex, propertyId] of object.propertyIds.entries()) {
          addIdentifier(propertyId, `${objectPath}.propertyIds[${propertyIndex}]`)
        }
      }

      const normalizedObjects = normalizeObjects(node.objects, `${path}.objects`)
      if (normalizedObjects.length === 0) {
        throw invalidScope(`${path}.objects must contain at least one concrete object type`)
      }
      for (const object of normalizedObjects) {
        addCompiledPropertyOccurrences(object.propertyIds.length)
        addCompiledIdentifierCharacters(
          object.objectTypeId.length + identifierCharacters(object.propertyIds)
        )
        objects.push(Object.freeze({ nodeId, ...object }))
      }

      for (const [linkIndex, link] of node.links.entries()) {
        const linkPath = `${path}.links[${linkIndex}]`
        if (!isRecord(link) || !Array.isArray(link.definitions) || !isRecord(link.target)) {
          throw invalidScope(`${linkPath} must contain definitions and a target node`)
        }
        if (link.definitions.length === 0) {
          throw invalidScope(`${linkPath}.definitions must not be empty`)
        }

        const definitions = normalizeConcreteDefinitions(
          link.definitions,
          `${linkPath}.definitions`,
          addIdentifier,
          addPropertyOccurrences,
          addCompiledPropertyOccurrences,
          addCompiledIdentifierCharacters,
          () => {
            concreteStepCount += 1
            if (concreteStepCount > OBJECT_READ_SCOPE_LIMITS.maxSteps) {
              throw invalidScope(
                `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxSteps} concrete link steps`
              )
            }
          }
        )
        const parentTypes = new Set(normalizedObjects.map((object) => object.objectTypeId))
        for (const definition of definitions) {
          if (!parentTypes.has(definition.sourceObjectTypeId)) {
            throw invalidScope(
              `${linkPath} selects source type '${definition.sourceObjectTypeId}' outside its parent node`
            )
          }
        }

        const childNodeId = visitNode(
          link.target as unknown as ObjectReadNode,
          `${linkPath}.target`,
          depth + 1
        )
        const childTypes = new Set(
          objects
            .filter((object) => object.nodeId === childNodeId)
            .map((object) => object.objectTypeId)
        )
        const targetTypes = new Set(definitions.map((definition) => definition.targetObjectTypeId))
        if (!setsEqual(childTypes, targetTypes)) {
          throw invalidScope(
            `${linkPath}.target object types must exactly match its definition target types`
          )
        }

        for (const definition of definitions) {
          steps.push(
            Object.freeze({
              nodeId: childNodeId,
              parentNodeId: nodeId,
              ...definition,
            })
          )
        }
      }
    } finally {
      visiting.delete(node)
    }

    return nodeId
  }

  for (const [rootIndex, root] of scope.roots.entries()) {
    const path = `roots[${rootIndex}]`
    if (!isRecord(root) || !isRecord(root.anchor) || !isRecord(root.node)) {
      throw invalidScope(`${path} must contain an exact anchor and a selection node`)
    }
    const objectTypeId = addIdentifier(root.anchor.objectTypeId, `${path}.anchor.objectTypeId`)
    const primaryId = addIdentifier(root.anchor.primaryId, `${path}.anchor.primaryId`)
    addCompiledIdentifierCharacters(objectTypeId.length + primaryId.length)
    const nodeId = visitNode(root.node as unknown as ObjectReadNode, `${path}.node`, 0)
    if (
      !objects.some((object) => object.nodeId === nodeId && object.objectTypeId === objectTypeId)
    ) {
      throw invalidScope(`${path}.anchor type '${objectTypeId}' is not selected by its root node`)
    }
    roots.push(Object.freeze({ nodeId, objectTypeId, primaryId }))
  }

  return Object.freeze({
    kind: "selected",
    roots: Object.freeze(roots),
    objects: Object.freeze(objects),
    steps: Object.freeze(steps),
  })
}

interface ScopeCaptureState {
  readonly visiting: Set<object>
  nodeCount: number
  objectSelectionCount: number
  concreteStepCount: number
  propertyOccurrenceCount: number
  identifierCharacterCount: number
}

interface CapturedArray {
  readonly value: readonly unknown[]
  readonly length: number
}

/**
 * Read every caller-controlled property once and detach it before another getter can mutate it.
 * The compiler only ever observes the resulting plain, deeply frozen snapshot.
 */
export function captureSelectedObjectReadScope(value: unknown): SelectedObjectReadScope {
  if (!isRecord(value)) {
    throw invalidScope("scope must be a selected scope with a roots array")
  }

  const kind = value.kind
  if (kind !== "selected") {
    throw invalidScope("scope must be a selected scope with a roots array")
  }

  const rootsValue = value.roots
  const rootsSource = captureArray(rootsValue, "roots")
  if (rootsSource.length > OBJECT_READ_SCOPE_LIMITS.maxNodes) {
    throw invalidScope(
      `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxNodes} selection nodes`
    )
  }

  const state: ScopeCaptureState = {
    visiting: new Set<object>(),
    nodeCount: 0,
    objectSelectionCount: 0,
    concreteStepCount: 0,
    propertyOccurrenceCount: 0,
    identifierCharacterCount: 0,
  }
  const roots: ObjectReadRoot[] = []
  for (let rootIndex = 0; rootIndex < rootsSource.length; rootIndex += 1) {
    const path = `roots[${rootIndex}]`
    const rootValue = rootsSource.value[rootIndex]
    if (!isRecord(rootValue)) {
      throw invalidScope(`${path} must contain an exact anchor and a selection node`)
    }

    const anchorValue = rootValue.anchor
    if (!isRecord(anchorValue)) {
      throw invalidScope(`${path} must contain an exact anchor and a selection node`)
    }
    const objectTypeId = captureIdentifier(
      state,
      anchorValue.objectTypeId,
      `${path}.anchor.objectTypeId`
    )
    const primaryId = captureIdentifier(state, anchorValue.primaryId, `${path}.anchor.primaryId`)
    const anchor = Object.freeze({ objectTypeId, primaryId })

    const nodeValue = rootValue.node
    if (!isRecord(nodeValue)) {
      throw invalidScope(`${path} must contain an exact anchor and a selection node`)
    }
    const node = captureNode(state, nodeValue, `${path}.node`, 0)
    roots.push(Object.freeze({ anchor, node }))
  }

  return Object.freeze({ kind, roots: Object.freeze(roots) })
}

function captureNode(
  state: ScopeCaptureState,
  value: Record<string, unknown>,
  path: string,
  depth: number
): ObjectReadNode {
  if (depth > OBJECT_READ_SCOPE_LIMITS.maxDepth) {
    throw invalidScope(
      `${path} exceeds the maximum link depth of ${OBJECT_READ_SCOPE_LIMITS.maxDepth}`
    )
  }
  if (state.nodeCount >= OBJECT_READ_SCOPE_LIMITS.maxNodes) {
    throw invalidScope(
      `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxNodes} selection nodes`
    )
  }
  if (state.visiting.has(value)) {
    throw invalidScope(`${path} contains a cyclic selection node`)
  }
  state.visiting.add(value)
  state.nodeCount += 1

  try {
    const objectsValue = value.objects
    const objectsSource = captureArray(objectsValue, `${path}.objects`)
    state.objectSelectionCount = reserveCount(
      state.objectSelectionCount,
      objectsSource.length,
      OBJECT_READ_SCOPE_LIMITS.maxObjectSelections,
      `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxObjectSelections} object selections`
    )
    const objects: ObjectReadObjectSelection[] = []
    for (let objectIndex = 0; objectIndex < objectsSource.length; objectIndex += 1) {
      const objectPath = `${path}.objects[${objectIndex}]`
      const objectValue = objectsSource.value[objectIndex]
      if (!isRecord(objectValue)) {
        throw invalidScope(`${objectPath} must contain an object type and property ids`)
      }

      const objectTypeId = captureIdentifier(
        state,
        objectValue.objectTypeId,
        `${objectPath}.objectTypeId`
      )
      const propertyIdsValue = objectValue.propertyIds
      const propertyIds = capturePropertyIds(state, propertyIdsValue, `${objectPath}.propertyIds`)
      objects.push(Object.freeze({ objectTypeId, propertyIds }))
    }

    const linksValue = value.links
    const linksSource = captureArray(linksValue, `${path}.links`)
    if (linksSource.length > OBJECT_READ_SCOPE_LIMITS.maxNodes - state.nodeCount) {
      throw invalidScope(
        `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxNodes} selection nodes`
      )
    }
    const links: ObjectReadLinkSelection[] = []
    for (let linkIndex = 0; linkIndex < linksSource.length; linkIndex += 1) {
      const linkPath = `${path}.links[${linkIndex}]`
      const linkValue = linksSource.value[linkIndex]
      if (!isRecord(linkValue)) {
        throw invalidScope(`${linkPath} must contain definitions and a target node`)
      }

      const definitionsValue = linkValue.definitions
      const definitionsSource = captureArray(definitionsValue, `${linkPath}.definitions`)
      if (definitionsSource.length === 0) {
        throw invalidScope(`${linkPath}.definitions must not be empty`)
      }
      if (definitionsSource.length > OBJECT_READ_SCOPE_LIMITS.maxSteps - state.concreteStepCount) {
        throw invalidScope(
          `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxSteps} concrete link steps`
        )
      }
      const definitions: ObjectReadLinkDefinitionSelection[] = []
      for (
        let definitionIndex = 0;
        definitionIndex < definitionsSource.length;
        definitionIndex += 1
      ) {
        const definitionPath = `${linkPath}.definitions[${definitionIndex}]`
        const definitionValue = definitionsSource.value[definitionIndex]
        definitions.push(captureDefinition(state, definitionValue, definitionPath))
      }

      const targetValue = linkValue.target
      if (!isRecord(targetValue)) {
        throw invalidScope(`${linkPath} must contain definitions and a target node`)
      }
      const target = captureNode(state, targetValue, `${linkPath}.target`, depth + 1)
      links.push(Object.freeze({ definitions: Object.freeze(definitions), target }))
    }

    return Object.freeze({ objects: Object.freeze(objects), links: Object.freeze(links) })
  } finally {
    state.visiting.delete(value)
  }
}

function captureDefinition(
  state: ScopeCaptureState,
  value: unknown,
  path: string
): ObjectReadLinkDefinitionSelection {
  if (!isRecord(value)) {
    throw invalidScope(`${path} must contain a concrete link definition`)
  }

  const sourceObjectTypeId = captureIdentifier(
    state,
    value.sourceObjectTypeId,
    `${path}.sourceObjectTypeId`
  )
  const linkId = captureIdentifier(state, value.linkId, `${path}.linkId`)

  const targetObjectTypeIdsValue = value.targetObjectTypeIds
  const targetObjectTypeIdsSource = captureArray(
    targetObjectTypeIdsValue,
    `${path}.targetObjectTypeIds`
  )
  if (targetObjectTypeIdsSource.length === 0) {
    throw invalidScope(`${path}.targetObjectTypeIds must not be empty`)
  }
  state.concreteStepCount = reserveCount(
    state.concreteStepCount,
    targetObjectTypeIdsSource.length,
    OBJECT_READ_SCOPE_LIMITS.maxSteps,
    `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxSteps} concrete link steps`
  )
  const targetObjectTypeIds = captureIdentifiers(
    state,
    targetObjectTypeIdsSource,
    `${path}.targetObjectTypeIds`
  )

  const propertyIdsValue = value.propertyIds
  const propertyIds = capturePropertyIds(state, propertyIdsValue, `${path}.propertyIds`)
  return Object.freeze({ sourceObjectTypeId, linkId, targetObjectTypeIds, propertyIds })
}

function capturePropertyIds(
  state: ScopeCaptureState,
  value: unknown,
  path: string
): readonly string[] {
  const source = captureArray(value, path)
  state.propertyOccurrenceCount = reserveCount(
    state.propertyOccurrenceCount,
    source.length,
    OBJECT_READ_SCOPE_LIMITS.maxPropertyOccurrences,
    `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxPropertyOccurrences} selected property occurrences`
  )
  return captureIdentifiers(state, source, path)
}

function captureIdentifiers(
  state: ScopeCaptureState,
  source: CapturedArray,
  path: string
): readonly string[] {
  const identifiers: string[] = []
  for (let index = 0; index < source.length; index += 1) {
    identifiers.push(captureIdentifier(state, source.value[index], `${path}[${index}]`))
  }
  return Object.freeze(identifiers)
}

function captureIdentifier(state: ScopeCaptureState, value: unknown, path: string): string {
  const identifier = nonEmptyString(value, path)
  state.identifierCharacterCount = reserveCount(
    state.identifierCharacterCount,
    identifier.length,
    OBJECT_READ_SCOPE_LIMITS.maxIdentifierCharacters,
    `scope exceeds the maximum of ${OBJECT_READ_SCOPE_LIMITS.maxIdentifierCharacters} identifier characters`
  )
  return identifier
}

function captureArray(value: unknown, path: string): CapturedArray {
  if (!Array.isArray(value)) {
    throw invalidScope(`${path} must be an array`)
  }
  const array = value as readonly unknown[]
  const length = array.length
  if (!Number.isSafeInteger(length) || length < 0) {
    throw invalidScope(`${path}.length must be a non-negative safe integer`)
  }
  return { value: array, length }
}

function reserveCount(current: number, count: number, limit: number, message: string): number {
  if (count > limit - current) throw invalidScope(message)
  return current + count
}

/** Admission bounds of a raw conditional scope, checked while its predicates are captured. */
const CONDITIONAL_READ_SCOPE_LIMITS = Object.freeze({
  maxPredicateDepth: 32,
  maxPredicateNodes: 4_096,
})

const SCALAR_KINDS: ReadonlySet<string> = new Set<QueryScalarKind>([
  "string",
  "uuid",
  "boolean",
  "integer",
  "double",
  "decimal",
  "date",
  "timestamp",
  "userRef",
  "groupRef",
  "artifactRef",
])

/**
 * Validate, detach and freeze a conditional scope exactly once.
 *
 * Core validated each predicate as a filter over its type and bound `currentUser()` and
 * `currentGroups()` to the reader, so this checks only the shape providers compile: an IR predicate made of JSON values, one per
 * concrete type. A placeholder left unbound would otherwise reach SQL as an ordinary value.
 */
export function compileConditionalObjectReadScope(
  rawScope: ConditionalObjectReadScope
): CompiledConditionalObjectReadScope {
  const value: unknown = rawScope
  if (!isRecord(value) || value.kind !== "conditional") {
    throw invalidScope("scope must be a conditional scope with a conditions array")
  }

  const source = captureArray(value.conditions, "conditions")
  const budget = { nodes: 0 }
  const objectTypeIds = new Set<string>()
  const conditions: ObjectReadCondition[] = []

  for (let index = 0; index < source.length; index += 1) {
    const path = `conditions[${index}]`
    const condition = source.value[index]
    if (!isRecord(condition)) {
      throw invalidScope(`${path} must contain an object type and a predicate`)
    }

    const objectTypeId = nonEmptyString(condition.objectTypeId, `${path}.objectTypeId`)
    // A padded id names no type, and would leave the type it was meant for unconditioned.
    if (objectTypeId.trim() !== objectTypeId) {
      throw invalidScope(`${path}.objectTypeId must not start or end with whitespace`)
    }
    if (objectTypeIds.has(objectTypeId)) {
      throw invalidScope(`${path} repeats the condition on '${objectTypeId}'`)
    }
    objectTypeIds.add(objectTypeId)

    const predicate = capturePredicate(condition.predicate, `${path}.predicate`, 0, budget)
    const visibility =
      condition.visibility === undefined
        ? undefined
        : captureVisibility(condition.visibility, `${path}.visibility`, budget)
    conditions.push(
      Object.freeze({ objectTypeId, predicate, ...(visibility ? { visibility } : {}) })
    )
  }

  conditions.sort((left, right) => compareStrings(left.objectTypeId, right.objectTypeId))

  return Object.freeze({
    kind: "conditional",
    conditions: Object.freeze(conditions),
  }) as CompiledConditionalObjectReadScope
}

/** The reader's keys, user, groups and remainder: shaped as providers read them, every predicate bound. */
function captureVisibility(
  value: unknown,
  path: string,
  budget: { nodes: number }
): ObjectReadVisibility {
  if (!isRecord(value)) throw invalidScope(`${path} must hold keys`)

  const source = captureArray(value.keys, `${path}.keys`)
  if (source.length === 0) throw invalidScope(`${path}.keys must not be empty`)

  const keys: ObjectVisibilityKeys[] = []
  for (let index = 0; index < source.length; index += 1) {
    keys.push(captureKeys(source.value[index], `${path}.keys[${index}]`, 0, budget))
  }

  let user: UserRef | undefined
  if (value.user !== undefined) {
    const ref = value.user
    if (!isRecord(ref) || ref.type !== "user" || Object.keys(ref).length !== 2) {
      throw invalidScope(`${path}.user must be a user reference`)
    }
    if (typeof ref.id !== "string" || ref.id.length === 0) {
      throw invalidScope(`${path}.user.id must be a non-empty string`)
    }
    user = Object.freeze({ type: "user", id: ref.id })
  }

  const groups =
    value.groups === undefined ? undefined : captureGroups(value.groups, `${path}.groups`)

  const remainder =
    value.remainder === undefined
      ? undefined
      : capturePredicate(value.remainder, `${path}.remainder`, 0, budget)

  return Object.freeze({
    keys: Object.freeze(keys),
    ...(user ? { user } : {}),
    ...(groups ? { groups } : {}),
    ...(remainder ? { remainder } : {}),
  })
}

function captureGroups(value: unknown, path: string): readonly GroupRef[] {
  const source = captureArray(value, path)

  const groups: GroupRef[] = []
  for (let index = 0; index < source.length; index += 1) {
    const group = source.value[index]
    if (!isGroupRef(group)) throw invalidScope(`${path}[${index}] must be a group reference`)

    groups.push(Object.freeze({ type: "group", id: group.id }))
  }
  return Object.freeze(groups)
}

function captureKeys(
  value: unknown,
  path: string,
  depth: number,
  budget: { nodes: number }
): ObjectVisibilityKeys {
  if (depth > CONDITIONAL_READ_SCOPE_LIMITS.maxPredicateDepth) {
    throw invalidScope(
      `${path} exceeds the maximum predicate depth of ${CONDITIONAL_READ_SCOPE_LIMITS.maxPredicateDepth}`
    )
  }

  budget.nodes += 1
  if (budget.nodes > CONDITIONAL_READ_SCOPE_LIMITS.maxPredicateNodes) {
    throw invalidScope(
      `scope exceeds the maximum of ${CONDITIONAL_READ_SCOPE_LIMITS.maxPredicateNodes} predicate nodes`
    )
  }

  if (!isRecord(value)) throw invalidScope(`${path} must be visibility keys`)

  switch (value.kind) {
    case "everyone":
      return Object.freeze({
        kind: "everyone",
        when: capturePredicate(value.when, `${path}.when`, depth + 1, budget),
      })

    case "user":
    case "users":
    case "group":
    case "groups":
      return Object.freeze({
        kind: value.kind,
        propertyId: nonEmptyString(value.propertyId, `${path}.propertyId`),
      })

    case "union": {
      const items = captureArray(value.items, `${path}.items`)
      if (items.length === 0) throw invalidScope(`${path}.items must not be empty`)

      const captured: ObjectVisibilityKeys[] = []
      for (let index = 0; index < items.length; index += 1) {
        captured.push(captureKeys(items.value[index], `${path}.items[${index}]`, depth + 1, budget))
      }
      return Object.freeze({ kind: "union", items: Object.freeze(captured) })
    }

    case "when":
      return Object.freeze({
        kind: "when",
        when: capturePredicate(value.when, `${path}.when`, depth + 1, budget),
        keys: captureKeys(value.keys, `${path}.keys`, depth + 1, budget),
      })

    default:
      throw invalidScope(`${path}.kind must be a kind of visibility keys`)
  }
}

function capturePredicate(
  value: unknown,
  path: string,
  depth: number,
  budget: { nodes: number }
): ObjectQueryPredicate {
  if (depth > CONDITIONAL_READ_SCOPE_LIMITS.maxPredicateDepth) {
    throw invalidScope(
      `${path} exceeds the maximum predicate depth of ${CONDITIONAL_READ_SCOPE_LIMITS.maxPredicateDepth}`
    )
  }

  budget.nodes += 1
  if (budget.nodes > CONDITIONAL_READ_SCOPE_LIMITS.maxPredicateNodes) {
    throw invalidScope(
      `scope exceeds the maximum of ${CONDITIONAL_READ_SCOPE_LIMITS.maxPredicateNodes} predicate nodes`
    )
  }

  if (!isRecord(value)) throw invalidScope(`${path} must be a query predicate`)

  const op = value.op
  switch (op) {
    case "and":
    case "or": {
      const items = captureArray(value.items, `${path}.items`)
      if (items.length === 0) throw invalidScope(`${path}.items must not be empty`)

      const captured: ObjectQueryPredicate[] = []
      for (let index = 0; index < items.length; index += 1) {
        captured.push(
          capturePredicate(items.value[index], `${path}.items[${index}]`, depth + 1, budget)
        )
      }
      return Object.freeze({ op, items: Object.freeze(captured) })
    }

    case "not":
      return Object.freeze({
        op,
        item: capturePredicate(value.item, `${path}.item`, depth + 1, budget),
      })

    case "constant":
      return Object.freeze({ op, value: captureBoolean(value.value, `${path}.value`) })

    case "exists": {
      const propertyId = nonEmptyString(value.propertyId, `${path}.propertyId`)
      return Object.freeze({ op, propertyId, value: captureBoolean(value.value, `${path}.value`) })
    }

    case "eq":
    case "neq":
    case "lt":
    case "lte":
    case "gt":
    case "gte":
    case "contains": {
      const propertyId = nonEmptyString(value.propertyId, `${path}.propertyId`)
      const compared = capturePredicateValue(value.value, `${path}.value`)
      const scalarKind = captureScalarKind(value.scalarKind, `${path}.scalarKind`)
      return Object.freeze({ op, propertyId, value: compared, ...scalarKind })
    }

    case "in": {
      const propertyId = nonEmptyString(value.propertyId, `${path}.propertyId`)
      const source = captureArray(value.values, `${path}.values`)
      if (source.length === 0) throw invalidScope(`${path}.values must not be empty`)

      const values: unknown[] = []
      for (let index = 0; index < source.length; index += 1) {
        values.push(capturePredicateValue(source.value[index], `${path}.values[${index}]`))
      }
      const scalarKind = captureScalarKind(value.scalarKind, `${path}.scalarKind`)
      return Object.freeze({ op, propertyId, values: Object.freeze(values), ...scalarKind })
    }

    default:
      throw invalidScope(`${path}.op must be a query predicate operator`)
  }
}

function capturePredicateValue(value: unknown, path: string): unknown {
  const reason = getInvalidJsonValueReason(value, path)
  if (reason) throw invalidScope(`${path} must be a JSON value; ${reason}`)

  const detached = JSON.parse(JSON.stringify(value)) as unknown
  if (containsReaderPlaceholder(detached)) {
    throw invalidScope(
      `${path} holds currentUser() or currentGroups(); bind the condition to its reader first`
    )
  }
  return deepFreeze(detached)
}

function captureBoolean(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") throw invalidScope(`${path} must be a boolean`)
  return value
}

function captureScalarKind(value: unknown, path: string): { scalarKind?: QueryScalarKind } {
  if (value === undefined) return {}
  if (typeof value !== "string" || !SCALAR_KINDS.has(value)) {
    throw invalidScope(`${path} must be a query scalar kind`)
  }
  return { scalarKind: value as QueryScalarKind }
}

function containsReaderPlaceholder(value: unknown): boolean {
  if (isReaderPlaceholder(value)) return true
  if (Array.isArray(value)) return value.some(containsReaderPlaceholder)
  return isRecord(value) && Object.values(value).some(containsReaderPlaceholder)
}

function deepFreeze<T>(value: T): T {
  if (!isRecord(value)) return value
  for (const child of Object.values(value)) deepFreeze(child)
  return Object.freeze(value)
}

/** Fail closed when a project-bound selected reader is accidentally reused across projects. */
export function assertObjectReaderProject(
  expectedProjectId: string,
  actualProjectId: string
): void {
  if (actualProjectId !== expectedProjectId) {
    throw new Error(
      `[Sixb] Object reader belongs to project '${expectedProjectId}', not '${actualProjectId}'.`
    )
  }
}

interface ConcreteDefinition {
  readonly sourceObjectTypeId: string
  readonly linkId: string
  readonly targetObjectTypeId: string
  readonly propertyIds: readonly string[]
}

function normalizeConcreteDefinitions(
  definitions: readonly ObjectReadLinkDefinitionSelection[],
  path: string,
  addIdentifier: (value: unknown, path: string) => string,
  addPropertyOccurrences: (count: number) => void,
  addCompiledPropertyOccurrences: (count: number) => void,
  addCompiledIdentifierCharacters: (count: number) => void,
  addConcreteStep: () => void
): readonly ConcreteDefinition[] {
  const propertiesByDefinition = new Map<
    string,
    {
      sourceObjectTypeId: string
      linkId: string
      targetObjectTypeId: string
      properties: Set<string>
    }
  >()

  for (const [index, definition] of definitions.entries()) {
    const definitionPath = `${path}[${index}]`
    if (
      !isRecord(definition) ||
      !Array.isArray(definition.targetObjectTypeIds) ||
      !Array.isArray(definition.propertyIds)
    ) {
      throw invalidScope(`${definitionPath} must contain a concrete link definition`)
    }
    const sourceObjectTypeId = addIdentifier(
      definition.sourceObjectTypeId,
      `${definitionPath}.sourceObjectTypeId`
    )
    const linkId = addIdentifier(definition.linkId, `${definitionPath}.linkId`)
    if (definition.targetObjectTypeIds.length === 0) {
      throw invalidScope(`${definitionPath}.targetObjectTypeIds must not be empty`)
    }
    addPropertyOccurrences(definition.propertyIds.length)
    let propertyIdentifierCharacters = 0
    for (const [propertyIndex, propertyId] of definition.propertyIds.entries()) {
      propertyIdentifierCharacters += addIdentifier(
        propertyId,
        `${definitionPath}.propertyIds[${propertyIndex}]`
      ).length
    }
    let targetIdentifierCharacters = 0
    for (const [targetIndex, value] of definition.targetObjectTypeIds.entries()) {
      addConcreteStep()
      targetIdentifierCharacters += addIdentifier(
        value,
        `${definitionPath}.targetObjectTypeIds[${targetIndex}]`
      ).length
    }

    // Reserve the complete concrete expansion before allocating collision-safe keys or copying
    // properties into per-target sets. One compact raw definition may otherwise amplify its
    // source/link/property identifiers once per target beyond the provider-neutral scope caps.
    addCompiledPropertyOccurrences(
      definition.propertyIds.length * definition.targetObjectTypeIds.length
    )
    const repeatedIdentifierCharacters =
      sourceObjectTypeId.length + linkId.length + propertyIdentifierCharacters
    addCompiledIdentifierCharacters(
      repeatedIdentifierCharacters * definition.targetObjectTypeIds.length +
        targetIdentifierCharacters
    )

    for (const [targetIndex, value] of definition.targetObjectTypeIds.entries()) {
      const targetObjectTypeId = nonEmptyString(
        value,
        `${definitionPath}.targetObjectTypeIds[${targetIndex}]`
      )
      const key = JSON.stringify([sourceObjectTypeId, linkId, targetObjectTypeId])
      const normalized = propertiesByDefinition.get(key) ?? {
        sourceObjectTypeId,
        linkId,
        targetObjectTypeId,
        properties: new Set<string>(),
      }
      for (const [propertyIndex, propertyId] of definition.propertyIds.entries()) {
        normalized.properties.add(
          nonEmptyString(propertyId, `${definitionPath}.propertyIds[${propertyIndex}]`)
        )
      }
      propertiesByDefinition.set(key, normalized)
    }
  }

  return [...propertiesByDefinition.values()]
    .sort(
      (left, right) =>
        left.sourceObjectTypeId.localeCompare(right.sourceObjectTypeId) ||
        left.linkId.localeCompare(right.linkId) ||
        left.targetObjectTypeId.localeCompare(right.targetObjectTypeId)
    )
    .map(({ properties, ...definition }) =>
      Object.freeze({
        ...definition,
        propertyIds: Object.freeze([...properties].sort()),
      })
    )
}

function identifierCharacters(values: readonly string[]): number {
  return values.reduce((total, value) => total + value.length, 0)
}

function normalizeObjects(
  selections: readonly ObjectReadObjectSelection[],
  path: string
): readonly ObjectReadObjectSelection[] {
  const propertiesByType = new Map<string, Set<string>>()
  for (const [index, selection] of selections.entries()) {
    if (!isRecord(selection) || !Array.isArray(selection.propertyIds)) {
      throw invalidScope(`${path}[${index}] must contain an object type and property ids`)
    }
    const objectTypeId = nonEmptyString(selection.objectTypeId, `${path}[${index}].objectTypeId`)
    const properties = propertiesByType.get(objectTypeId) ?? new Set<string>()
    for (const propertyId of normalizeIds(selection.propertyIds, `${path}[${index}].propertyIds`)) {
      properties.add(propertyId)
    }
    propertiesByType.set(objectTypeId, properties)
  }
  return [...propertiesByType]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([objectTypeId, properties]) =>
      Object.freeze({ objectTypeId, propertyIds: Object.freeze([...properties].sort()) })
    )
}

function normalizeIds(values: readonly string[], path: string): string[] {
  return [
    ...new Set(values.map((value, index) => nonEmptyString(value, `${path}[${index}]`))),
  ].sort()
}

function nonEmptyString(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidScope(`${path} must be a non-empty string`)
  }
  return value
}

function setsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((value) => right.has(value))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function invalidScope(message: string): Error {
  return new Error(`[Sixb] Invalid object read scope: ${message}.`)
}
