import { ruleValues } from "../events/legacy"
import type { PropertyChanges } from "../events/property-changes"
import { predicateProperties } from "../events/rule-properties"
import { buildEventSelectorPredicate, type EventSelectorSpec } from "../events/selectors"
import type { DomainEvent } from "../events/types"
import type { JsonValue } from "../json"
import type { StoredRuleValues } from "../materialization/events"
import { evaluatePredicate } from "../predicates"
import type {
  EventScheduleCondition,
  EventScheduleConditionScope,
  EventScheduleTriggerDefinition,
} from "./types"

export type RuntimeEventScheduleContext = Readonly<Record<string, unknown>>

export interface RuntimeEventScheduleDefinition {
  readonly kind: "schedule"
  readonly id: string
  readonly trigger: EventScheduleTriggerDefinition<EventSelectorSpec<unknown>>
}

export interface EventScheduleEvaluationResult<TEvent = unknown> {
  readonly schedule: RuntimeEventScheduleDefinition
  readonly event: TEvent
}

export function eventScheduleSubscribedEventTypes(
  schedule: RuntimeEventScheduleDefinition
): readonly DomainEvent["type"][] {
  return schedule.trigger.source.types ?? []
}

/**
 * The schedule's run for an event, or null when the event does not trigger it. A condition fires
 * on the edge, when an update makes it true, and is decided on the rule values the event stores.
 * An event stored before the condition existed holds none of the values it reads, and fires
 * nothing.
 */
export function evaluateEventSchedule(
  schedule: RuntimeEventScheduleDefinition,
  event: DomainEvent
): EventScheduleEvaluationResult | null {
  if (!buildEventSelectorPredicate(schedule.trigger.source)(event)) {
    return null
  }

  const eventContext = buildEventScheduleContext(event)
  if (!eventContext) {
    return null
  }

  const condition = schedule.trigger.condition
  if (!condition) {
    return {
      schedule,
      event: eventContext,
    }
  }

  const read = conditionProperties(condition)
  const stored = storedRuleValues(event, condition.scope, read)
  if (!stored || !holdsEvery(stored.values, read)) return null

  // A deletion leaves no state for a condition to hold in.
  const after = event.type.endsWith(".deleted") ? {} : stored.values
  const fields = fieldsForEvent(event)
  if (!evaluatePredicate(condition.predicate, { properties: after, fields })) {
    return null
  }

  if (isUpdateEvent(event)) {
    const before = priorValues(stored)
    if (evaluatePredicate(condition.predicate, { properties: before, fields })) {
      return null
    }
  }

  return {
    schedule,
    event: eventContext,
  }
}

export function buildEventScheduleContext(event: DomainEvent): RuntimeEventScheduleContext | null {
  switch (event.type) {
    case "object.created":
    case "object.updated":
    case "object.deleted":
      return {
        object: {
          objectTypeId: event.payload.objectTypeId,
          primaryId: event.payload.primaryId,
        },
      }
    case "link.created":
    case "link.updated":
    case "link.deleted":
      return {
        source: {
          objectTypeId: event.payload.sourceTypeId,
          primaryId: event.payload.sourceId,
        },
        target: {
          objectTypeId: event.payload.targetTypeId,
          primaryId: event.payload.targetId,
        },
        link: { id: event.payload.linkId },
      }
    case "dataset.version.committed":
      return { ...event.payload }
    case "sync.run.finished":
      return { ...event.payload }
    case "pipeline.run.finished":
      return { ...event.payload }
    case "user.joined":
    case "user.suspended":
    case "user.reactivated":
    case "user.invited":
    case "user.profile.updated":
      return { ...event.payload }
    case "connector.connection.connected":
    case "connector.connection.disconnected":
      return { ...event.payload }
    default:
      return null
  }
}

function fieldsForEvent(event: DomainEvent): Readonly<Record<string, unknown>> {
  if (event.topic !== "links") {
    return {}
  }

  return {
    "target.objectTypeId": event.payload.targetTypeId,
    "target.primaryId": event.payload.targetId,
  }
}

interface StoredValues {
  readonly values: Readonly<Record<string, JsonValue>>
  readonly previous: Readonly<Record<string, JsonValue>>
  readonly changes: PropertyChanges
}

/** The rule values an object or link event of the condition's scope stores. */
function storedRuleValues(
  event: DomainEvent,
  scope: EventScheduleConditionScope,
  read: readonly string[]
): StoredValues | undefined {
  if (scope === "event.object" && event.topic !== "objects") return undefined
  if (scope === "event.link" && event.topic !== "links") return undefined

  // Consumers that read the stream raw, as the orchestrator does, see what the event stores.
  const {
    values = {},
    previous = {},
    changes,
  } = event.payload as StoredRuleValues & {
    readonly changes: PropertyChanges
  }
  return { values: ruleValues(values, read), previous, changes }
}

/** The rule values before an update: those it changed as they were, and created ones unset. */
function priorValues(stored: StoredValues): Readonly<Record<string, JsonValue>> {
  const before: Record<string, JsonValue> = { ...stored.values, ...stored.previous }
  for (const [propertyId, operation] of Object.entries(stored.changes)) {
    if (operation === "created") delete before[propertyId]
  }
  return before
}

function holdsEvery(values: Readonly<Record<string, unknown>>, read: readonly string[]): boolean {
  return read.every((propertyId) => propertyId in values)
}

const propertiesRead = new WeakMap<EventScheduleCondition, readonly string[]>()

function conditionProperties(condition: EventScheduleCondition): readonly string[] {
  let read = propertiesRead.get(condition)
  if (!read) {
    read = [...predicateProperties(condition.predicate)]
    propertiesRead.set(condition, read)
  }
  return read
}

function isUpdateEvent(
  event: DomainEvent
): event is Extract<DomainEvent, { type: "object.updated" | "link.updated" }> {
  return event.type === "object.updated" || event.type === "link.updated"
}
