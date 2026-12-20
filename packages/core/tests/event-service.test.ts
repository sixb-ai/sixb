import { describe, expect, test } from "bun:test"
import { DomainEventService, EventsError, type StoredDomainEvent } from "../src/events"
import { objectPartitionKey } from "../src/materialization/event-envelopes"
import type { OntologyMaterializationEvent } from "../src/materialization/events"
import { InMemoryStorage, StorageCursorExpiredError } from "../src/storage"
import { logOntologyEvents } from "../src/testing"

function syncRunStarted(runId: string) {
  return {
    type: "sync.run.started" as const,
    payload: {
      syncId: "test-sync",
      runId,
      startedAt: "2026-05-20T10:00:00.000Z",
    },
  }
}

function scheduleTriggered(scheduleId: string) {
  return {
    type: "schedule.triggered" as const,
    payload: {
      scheduleId,
      occurrenceAt: "2026-05-20T10:00:00.000Z",
      triggeredAt: "2026-05-20T10:00:00.000Z",
      occurrenceKey: scheduleId,
    },
  }
}

function eventsOf(projectId = "project-a", storage = new InMemoryStorage()): DomainEventService {
  return new DomainEventService({ projectId, storage })
}

describe("DomainEventService", () => {
  test("appends an event to the log with what surrounds it", async () => {
    const runtime = eventsOf()

    const [event] = await runtime.append({
      correlationId: "corr-1",
      causationId: "cause-1",
      events: [
        {
          ...syncRunStarted("run-1"),
          metadata: { source: "unit-test" },
          idempotencyKey: "sync.run.started:run-1",
        },
      ],
    })

    expect(event).toMatchObject({
      projectId: "project-a",
      type: "sync.run.started",
      topic: "syncs",
      partitionKey: "test-sync:run-1",
      correlationId: "corr-1",
      causationId: "cause-1",
      metadata: { source: "unit-test" },
      idempotencyKey: "sync.run.started:run-1",
    })
    expect(await runtime.read()).toEqual([event!])
  })

  test("reads with cursor and filter semantics", async () => {
    const runtime = eventsOf()
    await runtime.append({
      events: [syncRunStarted("run-1"), scheduleTriggered("daily"), syncRunStarted("run-2")],
    })

    const first = (await runtime.read({ limit: 1 }))[0]
    const afterFirst = await runtime.read({ afterCursor: first?.cursor })
    expect(afterFirst.map((event) => event.type)).toEqual([
      "schedule.triggered",
      "sync.run.started",
    ])

    const syncs = await runtime.read({ topics: ["syncs"] })
    expect(syncs.map((event) => event.type)).toEqual(["sync.run.started", "sync.run.started"])

    const schedules = await runtime.read({ types: ["schedule.triggered"] })
    expect(schedules.map((event) => event.type)).toEqual(["schedule.triggered"])

    const impossible = await runtime.read({
      topics: ["schedules"],
      types: ["sync.run.started"],
    })
    expect(impossible).toEqual([])

    const limited = await runtime.read({ topics: ["syncs"], limit: 1 })
    expect(limited.map(runIds)).toEqual(["run-1"])
  })

  // Reproduce: drop the payload check of lastObjectEventBefore() in events/service.ts; the device
  // whose type id and primary id join to the same key answers for the deleted one.
  test("finds the last event of an object before another event", async () => {
    const storage = new InMemoryStorage()
    const runtime = eventsOf("project-a", storage)
    const marker = async (runId: string) => {
      const [event] = await runtime.append({ events: [syncRunStarted(runId)] })
      return event!.cursor
    }

    await logOntologyEvents(storage, [
      deviceEvent("object.created", "Device", "a:b", "first"),
      deviceEvent("object.updated", "Device", "a:b", "second"),
    ])
    const afterUpdate = await marker("after-update")
    await logOntologyEvents(storage, [deviceEvent("object.deleted", "Device", "a:b", "second")])
    const afterDeletion = await marker("after-deletion")
    await logOntologyEvents(storage, [deviceEvent("object.created", "Device:a", "b", "other")])
    const afterOther = await marker("after-other")

    const before = (cursor: string) =>
      runtime.lastObjectEventBefore({ cursor, objectTypeId: "Device", primaryId: "a:b" })

    expect(await before(afterUpdate)).toMatchObject({
      type: "object.updated",
      payload: { values: { name: "second" } },
    })
    expect((await before(afterDeletion))?.type).toBe("object.deleted")
    expect(await before(afterOther)).toBeUndefined()
  })

  test("says where the log ends, an empty one included", async () => {
    const runtime = eventsOf()
    const start = await runtime.latestCursor()

    const appended = await runtime.append({
      events: [syncRunStarted("run-1"), syncRunStarted("run-2")],
    })

    expect(await runtime.latestCursor()).toBe(appended.at(-1)?.cursor)
    expect((await runtime.read({ afterCursor: start })).map(runIds)).toEqual(["run-1", "run-2"])
  })

  // Removal proof: return after one page in `read` of events/service.ts.
  test("reads as many events as asked for, across the log's pages", async () => {
    const runtime = eventsOf()
    await runtime.append({
      events: Array.from({ length: 501 }, (_, index) => syncRunStarted(`run-${index}`)),
    })

    expect(await runtime.read()).toHaveLength(501)
    expect(await runtime.read({ limit: 3 })).toHaveLength(3)
  })

  test("isolates projects", async () => {
    const storage = new InMemoryStorage()
    const projectA = eventsOf("project-a", storage)
    const projectB = eventsOf("project-b", storage)

    await projectA.append({ events: [syncRunStarted("a")] })
    await projectB.append({ events: [syncRunStarted("b")] })

    expect((await projectA.read()).map(runIds)).toEqual(["a"])
    expect((await projectB.read()).map(runIds)).toEqual(["b"])
  })

  test("appends nothing when given nothing", async () => {
    expect(await eventsOf().append({ events: [] })).toEqual([])
  })

  test("a cursor the log did not give is expired", async () => {
    const failure = await eventsOf()
      .read({ afterCursor: "1767225600000-0" })
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(StorageCursorExpiredError)
  })

  test("refuses an event whose type this version does not know", async () => {
    const storage = new InMemoryStorage()
    const entry = { type: "unknown.event", key: "a", event: { type: "unknown.event" } }
    await storage.events.append({ projectId: "project-a", events: [entry] })

    const failure = await eventsOf("project-a", storage)
      .read({ types: ["unknown.event" as never] })
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(EventsError)
  })

  test("rejects directly authored ontology facts", async () => {
    const runtime = eventsOf()

    await expect(
      runtime.append({
        events: [
          {
            type: "object.created",
            payload: {
              objectTypeId: "Room",
              primaryId: "room-1",
              properties: {
                observedAt: new Date("2026-01-01T00:00:00.000Z"),
              },
              propertyChanges: {},
            },
          } as never,
        ],
      })
    ).rejects.toThrow("authoritative ontology fact")
  })

  test("rejects authorable events that cannot be stored as JSON", async () => {
    const runtime = eventsOf()

    // No authorable payload field accepts a non-JSON value, so the draft leaves its type behind to
    // reach the runtime check.
    await expect(
      runtime.append({
        events: [
          {
            ...syncRunStarted("run-1"),
            payload: {
              ...syncRunStarted("run-1").payload,
              startedAt: new Date("2026-01-01T00:00:00.000Z"),
            },
          } as never,
        ],
      })
    ).rejects.toThrow("cannot be stored")
  })
})

function runIds(event: StoredDomainEvent): string | undefined {
  return event.type === "sync.run.started" ? event.payload.runId : undefined
}

/** An event of a device whose name is `name`, as a commit logs it. */
function deviceEvent(
  type: "object.created" | "object.updated" | "object.deleted",
  objectTypeId: string,
  primaryId: string,
  name: string
): OntologyMaterializationEvent {
  return {
    id: `${type}:${objectTypeId}:${primaryId}:${name}`,
    schemaVersion: 1,
    projectId: "project-a",
    occurredAt: "2026-05-20T10:00:00.000Z",
    correlationId: "correlation-1",
    commitId: `commit:${type}`,
    type,
    topic: "objects",
    partitionKey: objectPartitionKey({ objectTypeId, primaryId }),
    payload: {
      objectTypeId,
      primaryId,
      changes: { name: type === "object.deleted" ? "cleared" : "updated" },
      values: { name },
    },
  }
}
