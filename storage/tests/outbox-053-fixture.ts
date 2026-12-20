import type { JsonValue } from "../../packages/core/src/json"
import type {
  OntologyMaterializationEvent,
  OntologyMaterializationEventDraft,
} from "../../packages/core/src/materialization/events"
import { storedOutboxEvent } from "../../packages/core/src/storage/ontology/provider-work"

/** An event as 053 stored it, before events named what changed instead of carrying objects. */
export interface DraftAt053 {
  readonly type: string
  readonly payload: Readonly<Record<string, JsonValue>>
}

/** One commit, the execution it ran under, and the events it wrote. */
export interface OutboxAt053 {
  readonly commit: {
    readonly projectId: string
    readonly id: string
    readonly committedAt: string
    readonly origin: Readonly<Record<string, JsonValue>>
  }
  readonly execution: {
    readonly correlationId: string
    readonly requestedBy?: Readonly<Record<string, JsonValue>>
    readonly executor: Readonly<Record<string, JsonValue>>
  }
  readonly drafts: readonly DraftAt053[]
}

/**
 * One commit, the execution it ran under, and its events, as an outbox at migration 053 held them:
 * each event a whole envelope, with who asked and what wrote copied from the execution, and a
 * creation's `propertyChanges` derived from its properties. The drafts are the shape 053 stored
 * and 054 keeps; delivery converts them to the current event.
 */
export const outboxAt053: OutboxAt053 = {
  commit: {
    projectId: "p",
    id: "c-1",
    committedAt: "2026-10-01T08:00:00.000Z",
    origin: { kind: "runtime", requestId: "req-1" },
  },
  execution: {
    correlationId: "correlation-1",
    requestedBy: { type: "user", id: "alice" },
    executor: { type: "request", requestId: "req-1" },
  },
  drafts: [
    {
      type: "object.created",
      payload: { objectTypeId: "Device", primaryId: "d-1", properties: { b: 2, a: [1] } },
    },
    {
      type: "object.updated",
      payload: {
        objectTypeId: "Device",
        primaryId: "d-1",
        properties: { a: true },
        propertyChanges: { a: { operation: "updated", before: [1], after: true } },
      },
    },
    {
      type: "link.created",
      payload: {
        sourceTypeId: "Device",
        sourceId: "d-1",
        linkId: "owner",
        targetTypeId: "User",
        targetId: "u-1",
      },
    },
    {
      type: "telemetry.appended",
      payload: {
        objectTypeId: "Device",
        objectId: "d-1",
        propertyId: "temperature",
        value: 21.5,
        at: "2026-10-01T07:59:00.000Z",
      },
    },
  ],
}

/** A stored 053 envelope: the event as 053 delivered it. */
export type EnvelopeAt053 = Readonly<Record<string, JsonValue>> & {
  readonly id: string
  readonly commitOrdinal: number
}

/** The envelopes 053 stored for an outbox, in commit order. */
export function envelopesAt053(outbox: OutboxAt053 = outboxAt053): readonly EnvelopeAt053[] {
  const { commit, execution, drafts } = outbox
  return drafts.map((draft, commitOrdinal) => {
    const payload = draft.payload
    return {
      id: `e-${commitOrdinal}`,
      schemaVersion: 1,
      projectId: commit.projectId,
      occurredAt: commit.committedAt,
      correlationId: execution.correlationId,
      origin: { ...commit.origin },
      ...(execution.requestedBy === undefined ? {} : { requestedBy: { ...execution.requestedBy } }),
      executor: { ...execution.executor },
      commitId: commit.id,
      commitOrdinal,
      type: draft.type,
      topic: topicOf(draft.type),
      partitionKey: partitionKeyOf(draft.type, payload),
      payload: draft.type.endsWith(".created")
        ? { ...payload, propertyChanges: createdChanges(payload.properties) }
        : payload,
    }
  })
}

/** Each of those events as the outbox is read once 054 has kept just their drafts. */
export function eventsAfter054(outbox: OutboxAt053 = outboxAt053): OntologyMaterializationEvent[] {
  const { commit, execution, drafts } = outbox
  return drafts.map((draft, ordinal) =>
    storedOutboxEvent(
      {
        commit: { projectId: commit.projectId, id: commit.id, committedAt: commit.committedAt },
        correlationId: execution.correlationId,
      },
      draft as unknown as OntologyMaterializationEventDraft,
      `e-${ordinal}`
    )
  )
}

function topicOf(type: string): string {
  if (type.startsWith("object.")) return "objects"
  if (type.startsWith("link.")) return "links"
  return "telemetry"
}

function partitionKeyOf(type: string, payload: Readonly<Record<string, JsonValue>>): string {
  const keys = type.startsWith("object.")
    ? ["objectTypeId", "primaryId"]
    : type.startsWith("link.")
      ? ["sourceTypeId", "sourceId", "linkId"]
      : ["objectTypeId", "objectId", "propertyId"]
  return keys.map((key) => payload[key]).join(":")
}

function createdChanges(properties: JsonValue | undefined): Record<string, JsonValue> {
  const values = (properties ?? {}) as Record<string, JsonValue>
  return Object.fromEntries(
    Object.keys(values)
      .sort()
      .map((key) => [key, { operation: "created", after: values[key] ?? null }])
  )
}
