import { compareStrings, type JsonValue } from "../json"
import type { OntologyMaterializationEventDraft } from "../materialization/events"
import type { PropertyChangeOperation, PropertyChanges } from "./property-changes"
import type { StoredDomainEvent } from "./types"

/**
 * Object and link events written before events named what changed carry whole objects: drafts an
 * outbox has yet to publish, and records the events stream still retains. These read them as
 * events written now. Remove them in the release after the one that ships them.
 *
 * Their values become the stored rule values, every property included. A property such an event
 * did not set reads as one no rule read then, so rules that read it decide as for an event written
 * before the rule existed.
 */
export function currentDraft(
  draft: OntologyMaterializationEventDraft
): OntologyMaterializationEventDraft {
  if (!isLegacyPayload(draft)) return draft
  const payload = currentPayload(draft.type, draft.payload)
  return { type: draft.type, payload } as OntologyMaterializationEventDraft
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
  const kind = event.type.split(".")[0]
  if (kind !== "object" && kind !== "link") return false

  const payload = event.payload as Record<string, unknown> | null
  return typeof payload === "object" && payload !== null && !("changes" in payload)
}

function currentPayload(type: string, payload: unknown): Record<string, unknown> {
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

  const current: Record<string, unknown> = {
    ...identity,
    changes: changes satisfies PropertyChanges,
  }
  if (Object.keys(values).length > 0) current.values = values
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
