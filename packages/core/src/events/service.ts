import { randomUUID } from "node:crypto"
import type {
  Broker,
  BrokerCursor,
  BrokerRecord,
  BrokerStreamDefinition,
  BrokerTrim,
} from "../broker"
import { type ErrorReporter, SixbErrorReporter } from "../error-reporting/reporter"
import { reportEventDeliveryFailure } from "../error-reporting/reports"
import { getInvalidJsonValueReason, type JsonValue } from "../json"
import { objectPartitionKey } from "../materialization/event-envelopes"
import type { OntologyMaterializationEvent } from "../materialization/events"
import {
  EVENT_DEFINITIONS,
  EVENT_TYPES,
  isDomainEventType,
  isOntologyFactType,
  resolveEventStorage,
} from "./definitions"
import { EventsError } from "./errors"
import { currentEvent } from "./legacy"
import type {
  DomainEvent,
  EventDraft,
  StoredAuthorableEvent,
  StoredDomainEvent,
  StoredObjectDeletedEvent,
  StoredObjectMutationEvent,
} from "./types"

// Keep domain events as a short recent log. This is 2 days in milliseconds.
export const DEFAULT_EVENTS_RETENTION_MS = 2 * 24 * 60 * 60 * 1000

// However much one burst writes, the log holds at most this many bytes of events: several hundred
// thousand object events, so two days of ordinary writes stay well under it.
export const DEFAULT_EVENTS_MAX_BYTES = 256 * 1024 * 1024

export const EVENTS_STREAM: BrokerStreamDefinition = {
  id: "__events",
  retention: { maxAgeMs: DEFAULT_EVENTS_RETENTION_MS, maxBytes: DEFAULT_EVENTS_MAX_BYTES },
}

export interface DomainEventServiceOptions {
  readonly projectId: string
  readonly broker: Broker
  readonly stream?: BrokerStreamDefinition
  /** Internal failure reporter. Defaults to the console when this runtime is used standalone. */
  readonly errorReporter?: ErrorReporter
}

export interface EventsAppendInput {
  readonly correlationId?: string
  readonly causationId?: string
  readonly events: readonly EventDraft[]
}

export interface EventsEmitOptions {
  /** Framework component that initiated the emission, such as `SixbPipelineWorker`. */
  readonly source: string
}

export interface EventsReadInput {
  readonly afterCursor?: string
  readonly limit?: number
  readonly topics?: readonly DomainEvent["topic"][]
  readonly types?: readonly DomainEvent["type"][]
}

export interface EventsSubscribeInput {
  /** Defaults to live-only delivery. `afterCursor` takes precedence when provided. */
  readonly from?: "latest" | "earliest"
  readonly afterCursor?: BrokerCursor
  readonly types?: readonly DomainEvent["type"][]
  /**
   * Called when the log's retention passed the subscription before it delivered every event:
   * events were missed, and delivery continues with the oldest retained one.
   */
  readonly onTrimmed?: (trim: BrokerTrim) => void
}

export interface ObjectEventBeforeInput {
  /** The event of the log to look before. */
  readonly cursor: string
  readonly objectTypeId: string
  readonly primaryId: string
}

const OBJECT_EVENT_TYPES = EVENT_TYPES.filter((type) => EVENT_DEFINITIONS[type].topic === "objects")

/** Exact, already-identified materialization event persisted before broker publication. @internal */
export type StableEventEnvelope = OntologyMaterializationEvent

/** Public domain-event log. Stable ontology envelopes are intentionally absent. */
export interface DomainEventLog {
  append(input: EventsAppendInput): Promise<readonly StoredDomainEvent[]>
  /**
   * Append events after the work that produced them has already succeeded.
   *
   * Contract: this never rejects. The caller's unit of work is done, so a delivery failure must not
   * turn a successful run into a failed one — the implementation escalates the loss instead.
   */
  emit(input: EventsAppendInput, options: EventsEmitOptions): Promise<void>
  read(input?: EventsReadInput): Promise<readonly StoredDomainEvent[]>
  latestCursor(): Promise<string | undefined>
  subscribe(
    input: EventsSubscribeInput,
    handler: (events: readonly StoredDomainEvent[]) => unknown
  ): Promise<() => void>
}

/** Internal port that reads the log for what an object held when another event happened. */
export interface ObjectEventHistory {
  /**
   * The last event of an object before an event of the log, which carries the state the object
   * held when that event happened. Undefined when the log keeps none.
   */
  lastObjectEventBefore(
    input: ObjectEventBeforeInput
  ): Promise<StoredObjectMutationEvent | StoredObjectDeletedEvent | undefined>
}

/** Narrow internal port used to publish envelopes already persisted in the ontology outbox. */
export interface StableEventPublisher {
  publishEnvelopes(envelopes: readonly StableEventEnvelope[]): Promise<readonly StoredDomainEvent[]>
}

/** Project-scoped domain event service backed by the shared broker provider. */
export class DomainEventService
  implements DomainEventLog, ObjectEventHistory, StableEventPublisher
{
  private readonly projectId: string
  private readonly broker: Broker
  private readonly stream: BrokerStreamDefinition
  private readonly errorReporter: ErrorReporter
  private readonly ensureStreamPromises = new Map<string, Promise<void>>()

  constructor(options: DomainEventServiceOptions) {
    this.projectId = options.projectId
    this.broker = options.broker
    this.stream = options.stream ?? EVENTS_STREAM
    this.errorReporter = options.errorReporter ?? new SixbErrorReporter()
  }

  /**
   * Append events after the work that produced them has already succeeded.
   *
   * Unlike `append`, this never rejects: the caller's unit of work is done, so a broker outage must not
   * turn a successful run into a failed one. It is not a swallow either — every event Sixb publishes is
   * a potential trigger edge (an event schedule, a workflow's wait node), so a lost batch is a
   * handler that silently never runs. The loss is escalated to `onError` as
   * `event.delivery.failed`, or to the default console reporter when no handler was configured.
   *
   * Framework emit sites want this. Application code wants `append`, which reports failure to the
   * caller and returns the stored envelopes.
   */
  async emit(input: EventsAppendInput, _options: EventsEmitOptions): Promise<void> {
    try {
      await this.append(input)
    } catch (error) {
      try {
        const eventTypes = input.events.map((event) => event.type)
        reportEventDeliveryFailure(this.errorReporter, error, {
          projectId: this.projectId,
          eventTypes,
        })
      } catch {
        // The contract above is absolute, so escalation cannot be the thing that breaks it.
      }
    }
  }

  async append(input: EventsAppendInput): Promise<readonly StoredDomainEvent[]> {
    if (input.events.length === 0) {
      return []
    }
    for (const event of input.events) {
      if (isOntologyFactType(event.type)) {
        throw new EventsError(
          `Event type '${event.type}' is an authoritative ontology fact and cannot be appended directly.`
        )
      }
    }

    const payloads = input.events.map((event) =>
      toStoredEventPayload({
        projectId: this.projectId,
        correlationId: input.correlationId,
        causationId: input.causationId,
        event,
      })
    )

    await this.ensureStream()
    const records = await this.broker.append({
      projectId: this.projectId,
      streamId: this.stream.id,
      records: payloads.map((payload) => ({
        name: payload.type,
        key: payload.partitionKey,
        payload: toBrokerRecordPayload(payload),
        idempotencyKey: payload.idempotencyKey,
      })),
    })

    if (records.length !== payloads.length) {
      throw new EventsError(
        `Broker returned ${records.length} record(s) for ${payloads.length} appended event(s).`
      )
    }

    return records.map(hydrateEventRecord)
  }

  /** Publishes persisted envelopes without changing their stable event identity. @internal */
  async publishEnvelopes(
    envelopes: readonly StableEventEnvelope[]
  ): Promise<readonly StoredDomainEvent[]> {
    if (envelopes.length === 0) {
      return []
    }

    for (const envelope of envelopes) {
      if (envelope.projectId !== this.projectId) {
        throw new EventsError(
          `Event '${envelope.id}' belongs to project '${envelope.projectId}', not '${this.projectId}'.`
        )
      }
      if (!isDomainEventType(envelope.type)) {
        throw new EventsError(`Event '${envelope.id}' has unknown event type.`)
      }
      if (EVENT_DEFINITIONS[envelope.type].topic !== envelope.topic) {
        throw new EventsError(
          `Event '${envelope.id}' topic '${envelope.topic}' does not match type '${envelope.type}'.`
        )
      }
    }

    await this.ensureStream()
    const records = await this.broker.append({
      projectId: this.projectId,
      streamId: this.stream.id,
      records: envelopes.map((envelope) => ({
        name: envelope.type,
        key: envelope.partitionKey,
        payload: toBrokerRecordPayload(envelope),
        idempotencyKey: envelope.id,
      })),
    })

    if (records.length !== envelopes.length) {
      throw new EventsError(
        `Broker returned ${records.length} record(s) for ${envelopes.length} published event(s).`
      )
    }

    return records.map(hydrateEventRecord)
  }

  async read(input: EventsReadInput = {}): Promise<readonly StoredDomainEvent[]> {
    if (input.limit !== undefined && input.limit <= 0) {
      return []
    }

    const names = resolveTypeFilter(input)
    if (names && names.length === 0) {
      return []
    }

    await this.ensureStream()
    const page = await this.broker.read({
      projectId: this.projectId,
      streamId: this.stream.id,
      afterCursor: input.afterCursor,
      limit: input.limit,
      names,
    })

    return page.records.map(hydrateEventRecord)
  }

  async lastObjectEventBefore(
    input: ObjectEventBeforeInput
  ): Promise<StoredObjectMutationEvent | StoredObjectDeletedEvent | undefined> {
    await this.ensureStream()
    const page = await this.broker.tail({
      projectId: this.projectId,
      streamId: this.stream.id,
      beforeCursor: input.cursor,
      limit: 1,
      names: OBJECT_EVENT_TYPES,
      keys: [objectPartitionKey(input)],
    })

    const [event] = page.records.map(hydrateEventRecord)
    if (event?.topic !== "objects") return undefined

    // A key joins two ids with a colon, so another object could share it: that one says nothing.
    const { objectTypeId, primaryId } = event.payload
    if (objectTypeId !== input.objectTypeId || primaryId !== input.primaryId) return undefined

    return event
  }

  async latestCursor(): Promise<string | undefined> {
    await this.ensureStream()
    return this.broker.latestCursor({
      projectId: this.projectId,
      streamId: this.stream.id,
    })
  }

  async subscribe(
    input: EventsSubscribeInput,
    handler: (events: readonly StoredDomainEvent[]) => unknown
  ): Promise<() => void> {
    await this.ensureStream()
    return this.broker.subscribe(
      {
        projectId: this.projectId,
        streamId: this.stream.id,
        from: input.from,
        afterCursor: input.afterCursor,
        names: input.types && input.types.length > 0 ? input.types : EVENT_TYPES,
      },
      (records) => {
        const events = records.map(hydrateEventRecord)
        if (events.length === 0) {
          return
        }

        try {
          return handler(events)
        } catch {
          // Preserve fire-and-forget subscriber semantics.
        }
      },
      { onTrimmed: input.onTrimmed }
    )
  }

  private ensureStream(): Promise<void> {
    const key = `${this.projectId}\0${this.stream.id}`
    let promise = this.ensureStreamPromises.get(key)
    if (!promise) {
      promise = this.broker
        .ensureStream({
          projectId: this.projectId,
          stream: this.stream,
        })
        .catch((error) => {
          if (this.ensureStreamPromises.get(key) === promise) {
            this.ensureStreamPromises.delete(key)
          }
          throw error
        })
      this.ensureStreamPromises.set(key, promise)
    }
    return promise
  }
}

export function createDomainEventService(options: DomainEventServiceOptions): DomainEventService {
  return new DomainEventService(options)
}

type StoredEventPayload = Omit<StoredAuthorableEvent, "cursor">

function toStoredEventPayload(params: {
  projectId: string
  correlationId?: string
  causationId?: string
  event: EventDraft
}): StoredEventPayload {
  const storage = resolveEventStorage(params.event)
  const payload: Record<string, unknown> = {
    id: randomUUID(),
    schemaVersion: 1,
    projectId: params.projectId,
    occurredAt: params.event.occurredAt ?? new Date().toISOString(),
    type: params.event.type,
    topic: storage.topic,
    partitionKey: storage.partitionKey,
    payload: params.event.payload,
  }

  setIfDefined(payload, "correlationId", params.correlationId)
  setIfDefined(payload, "causationId", params.causationId)
  setIfDefined(payload, "idempotencyKey", params.event.idempotencyKey)
  setIfDefined(payload, "origin", params.event.origin)
  setIfDefined(payload, "metadata", params.event.metadata)

  return payload as StoredEventPayload
}

function toBrokerRecordPayload(payload: StoredEventPayload | StableEventEnvelope): JsonValue {
  const reason = getInvalidJsonValueReason(payload, `event '${payload.type}' payload`)
  if (reason) {
    throw new EventsError(`Event '${payload.type}' cannot be stored in broker; ${reason}`)
  }

  return payload as unknown as JsonValue
}

function hydrateEventRecord(record: BrokerRecord): StoredDomainEvent {
  const payload = record.payload
  if (!isObjectRecord(payload)) {
    throw new EventsError(`Broker record at cursor '${record.cursor}' is not an event object.`)
  }

  const eventType = payload.type
  if (typeof eventType !== "string" || !isDomainEventType(eventType)) {
    throw new EventsError(`Broker record at cursor '${record.cursor}' has unknown event type.`)
  }

  if (record.name !== undefined && record.name !== eventType) {
    throw new EventsError(
      `Broker record name '${record.name}' does not match event type '${eventType}'.`
    )
  }

  return currentEvent({ ...payload, cursor: record.cursor } as StoredDomainEvent)
}

function resolveTypeFilter(input: {
  topics?: readonly DomainEvent["topic"][]
  types?: readonly DomainEvent["type"][]
}): readonly DomainEvent["type"][] {
  const topicTypes =
    input.topics && input.topics.length > 0
      ? EVENT_TYPES.filter((type) => input.topics?.includes(EVENT_DEFINITIONS[type].topic))
      : undefined

  if (!topicTypes) {
    return input.types && input.types.length > 0 ? input.types : EVENT_TYPES
  }

  if (!input.types || input.types.length === 0) {
    return topicTypes
  }

  const requestedTypes = new Set(input.types)
  return topicTypes.filter((type) => requestedTypes.has(type))
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function setIfDefined(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined) {
    target[key] = value
  }
}
