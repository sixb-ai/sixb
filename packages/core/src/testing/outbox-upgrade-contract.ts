import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { InMemoryBlobStorage } from "../blob-storage"
import { moveOutboxBeforeStart, moveOutboxToEventLog } from "../events/outbox-upgrade"
import type { EventDraft, StoredDomainEvent } from "../events/types"
import { InMemoryLakeStorage } from "../lake-storage"
import { SixbHost } from "../runtime/host"
import type { Storage } from "../storage"
import { readLoggedEvents } from "./logged-events"

/** A row an earlier version left in its outbox. */
export interface StoredOutboxRow {
  readonly id: string
  readonly commitOrdinal: number
  readonly event: { readonly type: string; readonly payload: unknown }
  readonly publishedAt?: string
}

export interface OutboxUpgradeContractOptions {
  readonly name: string
  readonly createStorage: () => Promise<Storage>
  readonly close?: (storage: Storage) => Promise<void>
  /** Writes rows as an earlier version's commit did: one commit of `project`, run by one execution. */
  readonly insert: (storage: Storage, rows: readonly StoredOutboxRow[]) => Promise<void>
}

const PROJECT = "outbox-upgrade"

/**
 * What an earlier version left in its outbox reaches the event log. To delete with
 * `events/outbox-upgrade.ts`.
 */
export function runOutboxUpgradeContractSuite(options: OutboxUpgradeContractOptions): void {
  describe(`${options.name} outbox upgrade`, () => {
    let storage: Storage

    beforeAll(async () => {
      storage = await options.createStorage()
    })
    afterAll(() => options.close?.(storage))

    // One case after another reads only its own events.
    let start: string
    beforeEach(async () => {
      start = await storage.events.end({ projectId: PROJECT })
    })
    const loggedIds = async () => {
      const page = await storage.events.read({ projectId: PROJECT, after: start, limit: 10_000 })
      return page.events.map(({ event }) => event.id)
    }

    // Removal proof: move one batch in `moveOutboxToEventLog` and return; the last event stays.
    test("moves what is left, published or not, in order, and empties the outbox", async () => {
      const ids = Array.from({ length: 1_001 }, (_, index) => `event-${index}`)
      await options.insert(storage, [
        ...ids.map((id, commitOrdinal) => ({ id, commitOrdinal, event: created(id) })),
        {
          id: "published",
          commitOrdinal: ids.length,
          event: created("published"),
          publishedAt: "2026-09-19T00:00:00.000Z",
        },
      ])

      await moveOutboxToEventLog({ projectId: PROJECT, storage })

      expect(await loggedIds()).toEqual([...ids, "published"])
      const left = await storage.ontology.outbox!.read({ projectId: PROJECT, limit: 10 })
      expect(left).toEqual([])
    })

    // Removal proof: drop `idempotencyKey` from `moveOutboxToEventLog`; the event is logged twice.
    test("logs an event once when a move is cut short after it wrote it", async () => {
      await options.insert(storage, [{ id: "cut", commitOrdinal: 5_000, event: created("cut") }])
      const { outbox } = storage.ontology
      const cutShort = {
        events: storage.events,
        ontology: {
          ...storage.ontology,
          outbox: {
            read: outbox!.read.bind(outbox),
            delete: () => Promise.reject(new Error("the process stopped")),
          },
        },
      }

      const failure = await moveOutboxToEventLog({ projectId: PROJECT, storage: cutShort }).catch(
        (error: unknown) => error
      )
      expect(failure).toMatchObject({ message: "the process stopped" })
      await moveOutboxToEventLog({ projectId: PROJECT, storage })

      expect(await loggedIds()).toEqual(["cut"])
    })

    // Removal proof: drop `idempotencyKey` from `moveOutboxToEventLog`; the processes log the
    // events they read together twice.
    test("logs each event once, in order, when processes that start together move at once", async () => {
      const ids = Array.from({ length: 1_001 }, (_, index) => `racing-${index}`)
      await options.insert(
        storage,
        ids.map((id, index) => ({ id, commitOrdinal: 6_000 + index, event: created(id) }))
      )

      const move = () => moveOutboxToEventLog({ projectId: PROJECT, storage })
      await Promise.all([move(), move(), move()])

      expect(await loggedIds()).toEqual(ids)
    })

    // A process restarts while an event of the earlier version waits in the outbox, then another
    // writes, then the orchestrator's pass moves what waited.
    //
    // Removal proof: drop `outboxUpgrade` where `runtime/host.ts` creates the event service; the
    // subscriber receives the old event, after the newer one.
    test("a subscriber never receives an event that waited in the outbox", async () => {
      await options.insert(storage, [{ id: "old", commitOrdinal: 7_000, event: created("old") }])
      const host = createHost(storage)

      const received: string[] = []
      const last = Promise.withResolvers<void>()
      const unsubscribe = await host.events.subscribe({ from: "latest" }, (events) => {
        for (const event of events) {
          received.push(nameOf(event))
          if (nameOf(event) === "last") last.resolve()
        }
      })

      try {
        await host.events.append({ events: [triggered("newer")] })
        await moveOutboxToEventLog({ projectId: PROJECT, storage })
        await host.events.append({ events: [triggered("last")] })
        await last.promise
      } finally {
        unsubscribe()
        await host.closeBroker()
      }

      expect(received).toEqual(["newer", "last"])
    })

    // A worker resumes a run, or the web server runs an Action, before anything in its process
    // reads the log. The orchestrator, which reads from where the earlier version stopped, then
    // reads both.
    //
    // Removal proof: return before the move in `moveOutboxBeforeStart`; the first read moves the
    // old event, after the newer one.
    test("keeps an old event before what a process writes once it started", async () => {
      await options.insert(storage, [
        { id: "waiting", commitOrdinal: 8_000, event: created("waiting") },
      ])
      const host = createHost(storage)

      try {
        await moveOutboxBeforeStart(host)
        await host.events.append({ events: [triggered("written-first")] })

        const read = await host.events.read({ afterCursor: start })
        expect(read.map(nameOf)).toEqual(["waiting", "written-first"])
      } finally {
        await host.closeBroker()
      }
    })

    // The migration cannot name the lanes of the orchestrator to come: it leaves one, `*`, where the
    // earlier version stopped. A lane a later deploy adds has nothing to catch up on.
    //
    // Removal proof: start every new lane at the end of the log in `readers.open`; what was logged
    // before the first orchestrator starts is never read.
    test("the first lanes of an upgraded project start where the earlier version stopped", async () => {
      const { events } = storage
      const reader = { projectId: PROJECT, reader: "upgraded" }
      await events.readers.open({ ...reader, lanes: ["*"] })
      await events.append({
        projectId: PROJECT,
        events: [{ type: "schedule.triggered", key: "k", event: { type: "schedule.triggered" } }],
      })
      const end = await events.end({ projectId: PROJECT })

      const first = await events.readers.open({ ...reader, lanes: ["sync:a", "sync:b"] })
      const next = await events.readers.open({ ...reader, lanes: ["sync:a", "sync:c"] })

      expect(first).toEqual(
        new Map([
          ["sync:a", start],
          ["sync:b", start],
        ])
      )
      expect(next).toEqual(
        new Map([
          ["sync:a", start],
          ["sync:c", end],
        ])
      )
    })

    // Removal proof: move the stored event as it is, without `withRuleValuesOnly`; it keeps the
    // whole object.
    test("moves an event stored with its whole object at the size of one written now", async () => {
      await options.insert(storage, [
        {
          id: "whole-object",
          commitOrdinal: 5_001,
          event: {
            type: "object.created",
            payload: {
              objectTypeId: "Device",
              primaryId: "old",
              properties: { name: "old", notes: "x".repeat(10_000) },
            },
          },
        },
      ])

      await moveOutboxToEventLog({
        projectId: PROJECT,
        storage,
        ruleProperties: {
          object: (objectTypeId) => (objectTypeId === "Device" ? ["name", "owner"] : undefined),
          link: () => undefined,
        },
      })

      const moved = (await readLoggedEvents(storage, PROJECT)).at(-1)
      expect(moved).toMatchObject({
        id: "whole-object",
        topic: "objects",
        partitionKey: "Device:old",
      })
      expect(moved?.payload).toEqual({
        objectTypeId: "Device",
        primaryId: "old",
        changes: { name: "created", notes: "created" },
        values: { name: "old", owner: null },
      })
    })
  })
}

/** A host of its own, as a process that starts has: nothing in it has moved the outbox yet. */
function createHost(storage: Storage): SixbHost {
  return new SixbHost({
    id: PROJECT,
    ontology: [],
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
}

function nameOf(event: StoredDomainEvent): string {
  return event.type === "schedule.triggered" ? event.payload.scheduleId : event.id
}

function triggered(scheduleId: string): EventDraft {
  const at = "2026-09-20T00:00:00.000Z"
  return {
    type: "schedule.triggered",
    payload: {
      scheduleId,
      occurrenceAt: at,
      triggeredAt: at,
      occurrenceKey: `${scheduleId}:${at}`,
    },
  }
}

function created(primaryId: string): StoredOutboxRow["event"] {
  return {
    type: "object.created",
    payload: { objectTypeId: "Device", primaryId, changes: { name: "created" } },
  }
}
