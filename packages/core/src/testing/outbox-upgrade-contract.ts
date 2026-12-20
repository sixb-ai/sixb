import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { moveOutboxToEventLog } from "../events/outbox-upgrade"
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

function created(primaryId: string): StoredOutboxRow["event"] {
  return {
    type: "object.created",
    payload: { objectTypeId: "Device", primaryId, changes: { name: "created" } },
  }
}
