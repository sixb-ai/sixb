import { compareStrings } from "../json"
import type { ObjectQueryPredicate } from "../objects/query/ir"
import type { OntologyDefinitionCatalog } from "../ontology/registry"
import type { Predicate } from "../predicates"
import type { ScheduleDefinition } from "../schedules/types"
import type { ViewCondition } from "../security/view-conditions"

/**
 * The properties Sixb's own rules read from an object or link event: view conditions decide who
 * receives it, and schedule `.where()` conditions whether it fires. Events name what changed and
 * carry no values, except these, which they store and never deliver.
 *
 * Each list is sorted; a type or link no rule reads has none.
 */
export interface RuleProperties {
  /** The properties rules read on objects of this concrete type. */
  object(objectTypeId: string): readonly string[] | undefined
  /** The properties rules read on this link of objects of this concrete type. */
  link(sourceTypeId: string, linkId: string): readonly string[] | undefined
}

export const NO_RULE_PROPERTIES: RuleProperties = Object.freeze({
  object: () => undefined,
  link: () => undefined,
})

/**
 * What rules read, computed once from the definitions. A view condition covers its type and every
 * subtype; a schedule's condition, the one type or link its selector names, which startup
 * validation makes every object and link selector name.
 */
export function ruleProperties(input: {
  readonly ontology: Pick<OntologyDefinitionCatalog, "listSubTypes">
  readonly viewConditions: readonly ViewCondition[]
  readonly schedules: readonly ScheduleDefinition[]
}): RuleProperties {
  const objects = new Map<string, Set<string>>()
  const links = new Map<string, Set<string>>()
  const add = (map: Map<string, Set<string>>, key: string, propertyIds: Iterable<string>) => {
    const read = [...propertyIds]
    if (read.length === 0) return

    const set = map.get(key) ?? new Set()
    for (const propertyId of read) set.add(propertyId)
    map.set(key, set)
  }

  for (const condition of input.viewConditions) {
    const read = queryPredicateProperties(condition.predicate)
    for (const objectTypeId of [
      condition.objectTypeId,
      ...input.ontology.listSubTypes(condition.objectTypeId),
    ]) {
      add(objects, objectTypeId, read)
    }
  }

  for (const schedule of input.schedules) {
    const trigger = schedule.trigger
    if (trigger.type !== "event" || !trigger.condition) continue
    const { source, condition } = trigger
    if (source.objectTypeId === undefined) continue

    const read = predicateProperties(condition.predicate)
    if (condition.scope === "event.object") add(objects, source.objectTypeId, read)
    else if (source.linkId !== undefined) {
      add(links, linkKey(source.objectTypeId, source.linkId), read)
    }
  }

  if (objects.size === 0 && links.size === 0) return NO_RULE_PROPERTIES

  const sorted = (map: Map<string, Set<string>>) =>
    new Map([...map].map(([key, set]) => [key, Object.freeze([...set].sort(compareStrings))]))
  const objectProperties = sorted(objects)
  const linkProperties = sorted(links)

  return Object.freeze({
    object: (objectTypeId: string) => objectProperties.get(objectTypeId),
    link: (sourceTypeId: string, linkId: string) =>
      linkProperties.get(linkKey(sourceTypeId, linkId)),
  })
}

function linkKey(sourceTypeId: string, linkId: string): string {
  return `${sourceTypeId}\u0000${linkId}`
}

/** The properties a schedule condition's predicate reads. */
export function predicateProperties(
  predicate: Predicate,
  read: Set<string> = new Set()
): Set<string> {
  switch (predicate.kind) {
    case "all":
    case "any":
      for (const child of predicate.predicates) predicateProperties(child, read)
      break
    case "not":
      predicateProperties(predicate.predicate, read)
      break
    case "property":
      read.add(predicate.propertyId)
      break
    case "field":
    case "link":
      break
  }
  return read
}

/** The properties an object query predicate reads. */
export function queryPredicateProperties(
  predicate: ObjectQueryPredicate,
  read: Set<string> = new Set()
): Set<string> {
  switch (predicate.op) {
    case "and":
    case "or":
      for (const item of predicate.items) queryPredicateProperties(item, read)
      break
    case "not":
      queryPredicateProperties(predicate.item, read)
      break
    case "constant":
      break
    default:
      read.add(predicate.propertyId)
  }
  return read
}
