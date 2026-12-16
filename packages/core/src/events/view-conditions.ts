import type {
  AuthorizedObjectReader,
  ReaderViewCondition,
} from "../execution/authorized-object-reader"
import type { Clearance } from "../execution/object-reader-clearance"
import { type ObjectKey, visibleObjects } from "../execution/visible-objects"
import type { JsonValue } from "../json"
import type { ObjectQueryPredicate } from "../objects/query/ir"
import { matchesPredicate } from "../objects/query/matches-predicate"
import { type ObjectBatchKey, objectBatchKey } from "../storage"
import { ruleValues } from "./legacy"
import type { PropertyChangeOperation, PropertyChanges } from "./property-changes"
import { queryPredicateProperties } from "./rule-properties"
import type {
  StoredDomainEvent,
  StoredObjectDeletedEvent,
  StoredObjectMutationEvent,
} from "./types"

/** Decided from the state the event carries, or by whether the reader sees the objects it names. */
type Decision = boolean | { readonly named: readonly ObjectKey[] }

/** Where the state of an object that no longer exists is found. */
export interface ObjectHistory {
  /** The objects among these that exist, whoever may see them. */
  existing(objects: readonly ObjectKey[]): Promise<ReadonlySet<ObjectBatchKey>>

  /** The last event of an object before this event, or undefined when the log keeps none. */
  lastEventBefore(
    event: StoredDomainEvent,
    object: ObjectKey
  ): Promise<StoredObjectMutationEvent | StoredObjectDeletedEvent | undefined>
}

/**
 * The events, in order, whose objects a reader sees under the conditions it views their types
 * through. An event that names no conditioned type passes: its grants decided it.
 *
 * - An object's creation or update is decided on the values it stores, as it left the object; its
 *   deletion on the values the object held.
 * - Link events and telemetry store no object values. The objects they name of a conditioned type
 *   are read through the reader as they are now, in one call for the batch, and so is an object
 *   whose event stores no value of a property its condition reads: one written before the rule.
 * - One that no longer exists is decided on the values it held when the event happened, from its
 *   last event before it. A reader who saw an object is told of its deletion, and one who never
 *   saw it is told nothing, as for a hidden object.
 */
export async function visibleUnderConditions(
  reader: AuthorizedObjectReader,
  events: readonly StoredDomainEvent[],
  conditions: ReadonlyMap<string, ReaderViewCondition>,
  clearance: Clearance,
  history: ObjectHistory
): Promise<readonly StoredDomainEvent[]> {
  if (conditions.size === 0) return events

  const decisions = events.map((event) => decide(event, conditions, clearance))

  const named = decisions.flatMap((decision) =>
    typeof decision === "boolean" ? [] : decision.named
  )
  const seenNow = await visibleObjects(reader, named)
  const seenThen = await seenBeforeDeletion(events, decisions, seenNow, conditions, history)

  return events.filter((_, index) => {
    const decision = decisions[index]!
    if (typeof decision === "boolean") return decision

    return decision.named.every((object) => {
      const key = objectBatchKey(object.objectTypeId, object.primaryId)
      return seenNow.has(key) || seenThen.has(eventObjectKey(index, key))
    })
  })
}

/**
 * Among the objects the reader does not see now, those that no longer exist and that it saw when
 * the event naming them happened, keyed by {@link eventObjectKey}.
 *
 * One that still exists is hidden, and its events with it. Only the others are looked up in the
 * log, so a reader pays for it only when an event names an object since deleted.
 */
async function seenBeforeDeletion(
  events: readonly StoredDomainEvent[],
  decisions: readonly Decision[],
  seenNow: ReadonlySet<ObjectBatchKey>,
  conditions: ReadonlyMap<string, ReaderViewCondition>,
  history: ObjectHistory
): Promise<ReadonlySet<string>> {
  const unseen = decisions.flatMap((decision, index) =>
    typeof decision === "boolean"
      ? []
      : decision.named
          .map((object) => ({
            index,
            object,
            key: objectBatchKey(object.objectTypeId, object.primaryId),
          }))
          .filter(({ key }) => !seenNow.has(key))
  )
  if (unseen.length === 0) return new Set()

  const unique = new Map(unseen.map(({ object, key }) => [key, object]))
  const existing = await history.existing([...unique.values()])
  const deleted = unseen.filter(({ key }) => !existing.has(key))

  const seenThen = await Promise.all(
    deleted.map(async ({ index, object }) => {
      const last = await history.lastEventBefore(events[index]!, object)
      if (!last) return false

      return matchesStored(last.payload.values, conditions.get(object.objectTypeId)!) === true
    })
  )

  return new Set(
    deleted.flatMap(({ index, key }, at) => (seenThen[at] ? [eventObjectKey(index, key)] : []))
  )
}

/** An object as one event of the batch names it. */
function eventObjectKey(index: number, key: ObjectBatchKey): string {
  return `${index}\u0000${key}`
}

function decide(
  event: StoredDomainEvent,
  conditions: ReadonlyMap<string, ReaderViewCondition>,
  clearance: Clearance
): Decision {
  switch (event.topic) {
    case "objects": {
      const { objectTypeId, primaryId } = event.payload
      const condition = conditions.get(objectTypeId)
      if (!condition) return true
      if (condition.hiddenBy(clearance)) return false

      // The object is visible in the state the event leaves it in. An update after which it no
      // longer is delivers nothing: the reader's copy stays stale until it reads the object again.
      return (
        matchesStored(event.payload.values, condition) ?? { named: [{ objectTypeId, primaryId }] }
      )
    }

    case "links": {
      const { sourceTypeId, sourceId, targetTypeId, targetId } = event.payload
      return namedObjects(conditions, clearance, [
        { objectTypeId: sourceTypeId, primaryId: sourceId },
        { objectTypeId: targetTypeId, primaryId: targetId },
      ])
    }

    case "telemetry": {
      const { objectTypeId, objectId } = event.payload
      return namedObjects(conditions, clearance, [{ objectTypeId, primaryId: objectId }])
    }

    default:
      return true
  }
}

/**
 * An update shown to a reader who could not see the object before it: what the object held then
 * is not this reader's to know. Decided on the event as stored, applied to the event as shown.
 *
 * Each change then reads as the object appearing with its new value. A property the update cleared
 * did not exist for this reader, so its change is left out.
 */
export function withoutHiddenPriorState(
  stored: StoredDomainEvent,
  shown: StoredDomainEvent,
  conditions: ReadonlyMap<string, ReaderViewCondition>
): StoredDomainEvent {
  if (stored.type !== "object.updated" || shown.type !== "object.updated") return shown

  const condition = conditions.get(stored.payload.objectTypeId)
  if (!condition) return shown

  const { previous, changes } = stored.payload
  const values =
    stored.payload.values &&
    ruleValues(stored.payload.values, conditionProperties(condition.predicate))
  if (matchesStored(values && priorValues(values, previous, changes), condition)) return shown

  const shownChanges: Record<string, PropertyChangeOperation> = {}
  for (const [propertyId, operation] of Object.entries(shown.payload.changes)) {
    if (operation !== "cleared") shownChanges[propertyId] = "created"
  }

  return { ...shown, payload: { ...shown.payload, changes: shownChanges } }
}

/** The rule values an object held before an update, from those it left and what changed. */
function priorValues(
  values: Readonly<Record<string, JsonValue>>,
  previous: Readonly<Record<string, JsonValue>> | undefined,
  changes: PropertyChanges
): Record<string, JsonValue> {
  const prior: Record<string, JsonValue> = { ...values, ...previous }
  for (const [propertyId, operation] of Object.entries(changes)) {
    if (operation === "created" && propertyId in prior) prior[propertyId] = null
  }
  return prior
}

/**
 * Whether stored rule values match a condition: undefined when they lack a property it reads,
 * because the event was written before the rule that reads it.
 *
 * An event stores an unset property as null, to tell it from one it never recorded. An object
 * holds no such key, so the values are matched without them: `exists()` decides the same way on
 * the event as on the object.
 */
function matchesStored(
  values: Readonly<Record<string, JsonValue>> | undefined,
  condition: ReaderViewCondition
): boolean | undefined {
  const reads = conditionProperties(condition.predicate)
  const known = values && ruleValues(values, reads)
  if (reads.length > 0 && (known === undefined || reads.some((id) => !(id in known)))) {
    return undefined
  }

  const properties: Record<string, JsonValue> = {}
  for (const [propertyId, value] of Object.entries(known ?? {})) {
    if (value !== null) properties[propertyId] = value
  }
  return matchesPredicate({ properties }, condition.predicate)
}

const propertiesRead = new WeakMap<ObjectQueryPredicate, readonly string[]>()

function conditionProperties(predicate: ObjectQueryPredicate): readonly string[] {
  let read = propertiesRead.get(predicate)
  if (!read) {
    read = [...queryPredicateProperties(predicate)]
    propertiesRead.set(predicate, read)
  }
  return read
}

/** The objects of a conditioned type among these, which the reader must see. */
function namedObjects(
  conditions: ReadonlyMap<string, ReaderViewCondition>,
  clearance: Clearance,
  objects: readonly ObjectKey[]
): Decision {
  const conditioned = objects.filter((object) => conditions.has(object.objectTypeId))
  if (conditioned.length === 0) return true

  if (conditioned.some((object) => conditions.get(object.objectTypeId)!.hiddenBy(clearance))) {
    return false
  }

  return { named: conditioned }
}
