import { randomUUID } from "node:crypto"
import { getInvalidJsonValueReason, type JsonObject } from "../json"
import type {
  AppendEventsInput,
  EventLogEntry,
  LoggedEvent,
  Storage,
  StorageTransaction,
} from "../storage"
import { isDomainEventType, isOntologyFactType, resolveEventStorage } from "./definitions"
import { EventsError } from "./errors"
import type { EventDraft, StoredDomainEvent } from "./types"

export interface EventsAppendInput {
  readonly correlationId?: string
  readonly causationId?: string
  readonly events: readonly EventDraft[]
}

/**
 * Appends events in the transaction that does the work they tell of: they exist if it commits, and
 * nothing can end between the two. What a run, a member or an artifact does goes through here.
 * Storage itself also fits, for an event keyed so that whoever does the work again says it once.
 */
export async function appendEventsIn(
  tx: { readonly events: { append(input: AppendEventsInput): Promise<unknown> } },
  input: EventsAppendInput & { readonly projectId: string }
): Promise<void> {
  await tx.events.append(eventLogInput(input))
}

/** Runs `write` in a transaction that also logs the events telling of what it wrote. */
export function writeWithEvents<T>(
  host: {
    readonly projectId: string
    readonly storage: Pick<Storage, "transaction">
    readonly correlationId?: string
  },
  write: (tx: StorageTransaction) => Promise<T>,
  events: (written: T) => readonly EventDraft[]
): Promise<T> {
  const { projectId, correlationId } = host

  return host.storage.transaction(async (tx) => {
    const written = await write(tx)
    await appendEventsIn(tx, { projectId, correlationId, events: events(written) })
    return written
  })
}

/** Event drafts as the log stores them: whole, but for the cursor it gives them. */
export function eventLogInput(
  input: EventsAppendInput & { readonly projectId: string }
): AppendEventsInput {
  return {
    projectId: input.projectId,
    events: input.events.map((event) => {
      if (isOntologyFactType(event.type)) {
        throw new EventsError(
          `Event type '${event.type}' is an authoritative ontology fact and cannot be appended directly.`
        )
      }
      return eventLogEntry(input, event)
    }),
  }
}

export function storedDomainEvent(logged: LoggedEvent): StoredDomainEvent {
  const { type } = logged.event
  if (typeof type !== "string" || !isDomainEventType(type)) {
    throw new EventsError(`The event at cursor '${logged.cursor}' has an unknown type.`)
  }
  return { ...logged.event, cursor: logged.cursor } as unknown as StoredDomainEvent
}

function eventLogEntry(
  input: Omit<EventsAppendInput, "events"> & { readonly projectId: string },
  draft: EventDraft
): EventLogEntry {
  const { topic, partitionKey } = resolveEventStorage(draft)
  const event: Record<string, unknown> = {
    id: randomUUID(),
    schemaVersion: 1,
    projectId: input.projectId,
    occurredAt: draft.occurredAt ?? new Date().toISOString(),
    type: draft.type,
    topic,
    partitionKey,
    payload: draft.payload,
  }

  setIfDefined(event, "correlationId", input.correlationId)
  setIfDefined(event, "causationId", input.causationId)
  setIfDefined(event, "idempotencyKey", draft.idempotencyKey)
  setIfDefined(event, "origin", draft.origin)
  setIfDefined(event, "metadata", draft.metadata)
  assertJson(event, draft.type)

  return {
    type: draft.type,
    key: partitionKey,
    event,
    ...(draft.idempotencyKey === undefined ? {} : { idempotencyKey: draft.idempotencyKey }),
  }
}

function assertJson(event: Record<string, unknown>, type: string): asserts event is JsonObject {
  const reason = getInvalidJsonValueReason(event, `event '${type}' payload`)
  if (reason) throw new EventsError(`Event '${type}' cannot be stored; ${reason}`)
}

function setIfDefined(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined) target[key] = value
}
