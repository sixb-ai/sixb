import { compareStrings, type JsonValue } from "../json"
import type {
  OntologyMaterializationEvent,
  OntologyMaterializationEventDraft,
  StoredRuleValues,
} from "../materialization/events"
import type { PropertyChangeOperation, PropertyChanges } from "./property-changes"
import type { RuleProperties } from "./rule-properties"
import type { StoredDomainEvent } from "./types"

/**
 * Object and link events written before events named what changed carry whole objects, and
 * telemetry events one point each: drafts an outbox has yet to publish, and records the events
 * stream still retains. These read them as events written now. Remove them in the release after
 * the one that ships them.
 *
 * Their values become the stored rule values: the whole object, so a property one lacks was
 * unset. {@link ruleValues} reads it so, and the outbox keeps only the properties rules read
 * ({@link withRuleValuesOnly}) before it publishes one.
 */
export function currentDraft(
  draft: OntologyMaterializationEventDraft
): OntologyMaterializationEventDraft {
  if (!isLegacyPayload(draft)) return draft
  const payload = currentPayload(draft.type, draft.payload)
  return { type: draft.type, payload } as OntologyMaterializationEventDraft
}

/**
 * The values of events converted here, each its whole object. Known by identity, in this process
 * only: nothing stores the mark.
 */
const wholeObjects = new WeakSet<object>()

/**
 * Stored values as a rule reading these properties sees them. A converted event holds its whole
 * object, so a property it lacks was unset and reads as null, as an event written now stores it.
 * Any other event's values are returned as they are.
 */
export function ruleValues(
  values: Readonly<Record<string, JsonValue>>,
  read: readonly string[]
): Readonly<Record<string, JsonValue>> {
  if (!wholeObjects.has(values) || read.every((propertyId) => propertyId in values)) return values

  const known: Record<string, JsonValue> = { ...values }
  for (const propertyId of read) known[propertyId] ??= null
  return known
}

/**
 * A converted event as one written now stores it: with the values of the properties rules read,
 * not its whole object. The outbox publishes old drafts through this, so they reach the log at the
 * size of an event written now.
 */
export function withRuleValuesOnly(
  event: OntologyMaterializationEvent,
  rules: RuleProperties
): OntologyMaterializationEvent {
  switch (event.topic) {
    case "objects": {
      const { values, previous, ...payload } = event.payload
      if (values === undefined || !wholeObjects.has(values)) return event
      const read = rules.object(payload.objectTypeId)
      return { ...event, payload: { ...payload, ...readValues(read, values, previous) } }
    }
    case "links": {
      const { values, previous, ...payload } = event.payload
      if (values === undefined || !wholeObjects.has(values)) return event
      const read = rules.link(payload.sourceTypeId, payload.linkId)
      return { ...event, payload: { ...payload, ...readValues(read, values, previous) } }
    }
    default:
      return event
  }
}

/** Of a whole object's values, and those it held before, the ones these rules read. */
function readValues(
  read: readonly string[] | undefined,
  values: Readonly<Record<string, JsonValue>>,
  previous: Readonly<Record<string, JsonValue>> | undefined
): StoredRuleValues {
  if (read === undefined) return {}

  const kept: Record<string, JsonValue> = {}
  const before: Record<string, JsonValue> = {}
  for (const propertyId of read) {
    kept[propertyId] = values[propertyId] ?? null
    if (previous !== undefined && propertyId in previous) before[propertyId] = previous[propertyId]!
  }
  return Object.keys(before).length > 0 ? { values: kept, previous: before } : { values: kept }
}

/** A retained broker record as an event written now, without the attribution events dropped. */
export function currentEvent(event: StoredDomainEvent): StoredDomainEvent {
  if (!isLegacyPayload(event)) return event

  const {
    origin: _origin,
    executor: _executor,
    requestedBy: _requestedBy,
    commitOrdinal: _commitOrdinal,
    ...envelope
  } = event as StoredDomainEvent & Record<string, unknown>
  return { ...envelope, payload: currentPayload(event.type, event.payload) } as StoredDomainEvent
}

type LegacyChange = { readonly operation: PropertyChangeOperation; readonly before?: JsonValue }

interface LegacyPayload {
  readonly properties?: Readonly<Record<string, JsonValue>>
  readonly propertyChanges?: Readonly<Record<string, LegacyChange>>
}

function isLegacyPayload(event: { readonly type: string; readonly payload: unknown }): boolean {
  const { type, payload } = event
  if (typeof payload !== "object" || payload === null) return false
  if (type === "telemetry.appended") return !("latest" in payload)

  const kind = type.split(".")[0]
  return (kind === "object" || kind === "link") && !("changes" in payload)
}

function currentPayload(type: string, payload: unknown): Record<string, unknown> {
  return type === "telemetry.appended"
    ? currentTelemetryPayload(payload)
    : currentChangesPayload(type, payload)
}

/** A one-point event is a series append of one point. */
function currentTelemetryPayload(payload: unknown): Record<string, unknown> {
  const { value, at, unit, ...series } = payload as {
    readonly value: JsonValue
    readonly at: string
    readonly unit?: string
  } & Record<string, unknown>
  const latest = { value, at, ...(unit === undefined ? {} : { unit }) }
  return { ...series, count: 1, from: at, to: at, latest }
}

function currentChangesPayload(type: string, payload: unknown): Record<string, unknown> {
  const {
    properties = {},
    propertyChanges,
    redactions: _redactions,
    ...identity
  } = payload as LegacyPayload & Record<string, unknown>

  // A stored creation left its changes out: they are its properties, each created.
  const changed = propertyChanges ?? createdChanges(properties)
  const changes: Record<string, PropertyChangeOperation> = {}
  for (const id of Object.keys(changed).sort(compareStrings)) {
    changes[id] = changed[id]!.operation
  }

  const deleted = type.endsWith(".deleted")
  const values = deleted ? beforeValues(changed) : properties
  const previous = type.endsWith(".updated") ? beforeValues(changed) : {}

  wholeObjects.add(values)
  const current: Record<string, unknown> = {
    ...identity,
    changes: changes satisfies PropertyChanges,
    values,
  }
  if (Object.keys(previous).length > 0) current.previous = previous
  return current
}

function createdChanges(
  properties: Readonly<Record<string, JsonValue>>
): Readonly<Record<string, LegacyChange>> {
  return Object.fromEntries(
    Object.keys(properties).map((id) => [id, { operation: "created" as const }])
  )
}

/** The value each updated or cleared property held before the event. */
function beforeValues(changes: Readonly<Record<string, LegacyChange>>): Record<string, JsonValue> {
  const before: Record<string, JsonValue> = {}
  for (const [id, change] of Object.entries(changes)) {
    if (change.operation !== "created" && change.before !== undefined) before[id] = change.before
  }
  return before
}
