import { describe, expect, test } from "bun:test"
import { BrokerError } from "../broker/errors"
import type {
  Broker,
  BrokerRecord,
  BrokerRecordInput,
  BrokerStreamDefinition,
} from "../broker/types"
import type { JsonValue } from "../json"

export interface BrokerContractSuiteOptions<TBroker extends Broker = Broker> {
  /** Factory that produces a fresh `Broker` instance for each test case. */
  readonly createBroker: () => TBroker | Promise<TBroker>
  /** Optional cleanup invoked after every test case. */
  readonly teardown?: (broker: TBroker) => void | Promise<void>
  /**
   * Retention age used by the maxAgeMs assertion. Defaults to 20ms.
   * Providers with coarse server-side retention can increase this in their own suite.
   */
  readonly maxAgeMs?: number
  /**
   * Time to wait for maxAgeMs retention to expire. Defaults to `maxAgeMs + 20`.
   */
  readonly maxAgeWaitMs?: number
  /**
   * Time to wait after registering a live subscription before appending records.
   * Defaults to 0 for synchronous providers.
   */
  readonly subscriptionSetupMs?: number
  /**
   * Time to wait for asynchronous subscription delivery. Defaults to 200ms.
   */
  readonly subscriptionDeliveryTimeoutMs?: number
  /**
   * Poll interval while waiting for asynchronous subscription delivery. Defaults to 10ms.
   */
  readonly subscriptionPollIntervalMs?: number
  /**
   * Lets `ms` milliseconds pass for the provider. Defaults to a real sleep. An in-process
   * provider can advance fake timers here instead, so the waits above cost no wall time.
   */
  readonly sleep?: (ms: number) => Promise<void>
}

const eventsStream: BrokerStreamDefinition = { id: "__events" }
const retainedStream: BrokerStreamDefinition = { id: "__retained", retention: { maxRecords: 2 } }

/**
 * Runs the shared `Broker` contract against any provider.
 *
 * The contract intentionally stays small: append records, read retained records
 * by exclusive cursor, subscribe to retained/live streams, and apply portable
 * retention. Provider-specific administration and durable consumer identity
 * are outside the V1 broker surface.
 */
export function runBrokerContractSuite<TBroker extends Broker>(
  label: string,
  options: BrokerContractSuiteOptions<TBroker>
): void {
  const maxAgeMs = options.maxAgeMs ?? 20
  const maxAgeWaitMs = options.maxAgeWaitMs ?? maxAgeMs + 20
  const subscriptionSetupMs = options.subscriptionSetupMs ?? 0
  const subscriptionDeliveryTimeoutMs = options.subscriptionDeliveryTimeoutMs ?? 200
  const subscriptionPollIntervalMs = options.subscriptionPollIntervalMs ?? 10
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms))
  const waitUntil = async (
    predicate: () => boolean,
    params: { timeoutMs: number; intervalMs: number; message: string }
  ): Promise<void> => {
    const deadline = Date.now() + params.timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) {
        return
      }
      await sleep(params.intervalMs)
    }
    throw new Error(`${params.message} within ${params.timeoutMs}ms`)
  }

  const withBroker = async (body: (broker: TBroker) => Promise<void>): Promise<void> => {
    const broker = await options.createBroker()
    try {
      await body(broker)
    } finally {
      await options.teardown?.(broker)
    }
  }

  describe(label, () => {
    describe("append", () => {
      test("returns stored records with cursors and timestamps", async () => {
        await withBroker(async (broker) => {
          const before = Date.now()

          const records = await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [
              {
                name: "test.record",
                key: "Room:room-1",
                payload: { objectTypeId: "Room", primaryId: "room-1" },
              },
            ],
          })

          expect(records).toHaveLength(1)
          expect(records[0]).toMatchObject({
            streamId: eventsStream.id,
            name: "test.record",
            key: "Room:room-1",
            payload: { objectTypeId: "Room", primaryId: "room-1" },
          })
          expect(records[0]?.cursor).toBeTruthy()
          // The time may be of the provider's server, whose clock is not quite this process's.
          expect(Date.parse(records[0]!.publishedAt)).toBeGreaterThanOrEqual(before - 1_000)
        })
      })

      test("snapshots appended payloads", async () => {
        await withBroker(async (broker) => {
          const payload = { nested: { value: "before" } }

          const [record] = await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [{ payload }],
          })
          payload.nested.value = "after"

          expect(record?.payload).toEqual({ nested: { value: "before" } })
          const [readBack] = await readRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
          })
          expect(readBack?.payload).toEqual({ nested: { value: "before" } })
        })
      })

      test("stores a record once per idempotency key, and answers with the first", async () => {
        await withBroker(async (broker) => {
          const [first] = await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [{ name: "test.record", payload: { id: 1 }, idempotencyKey: "same" }],
          })
          const [second] = await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [{ name: "test.record", payload: { id: 2 }, idempotencyKey: "same" }],
          })

          expect(second?.cursor).toBe(first?.cursor)
          expect(second?.payload).toEqual({ id: 1 })
          expect(
            await readRecords(broker, { projectId: "project-a", stream: eventsStream })
          ).toEqual([first!])
        })
      })

      test("keeps an idempotency key to its project", async () => {
        await withBroker(async (broker) => {
          for (const projectId of ["project-a", "project-b"]) {
            await appendRecords(broker, {
              projectId,
              stream: eventsStream,
              records: [{ payload: { projectId }, idempotencyKey: "same" }],
            })
          }

          const records = await readRecords(broker, {
            projectId: "project-b",
            stream: eventsStream,
          })
          expect(records.map((record) => record.payload)).toEqual([{ projectId: "project-b" }])
        })
      })

      test("stores every record of an append with different keys or none", async () => {
        await withBroker(async (broker) => {
          const records = await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [
              { payload: { id: 1 }, idempotencyKey: "one" },
              { payload: { id: 2 }, idempotencyKey: "two" },
              { payload: { id: 3 } },
              { payload: { id: 4 } },
            ],
          })

          expect(new Set(records.map((record) => record.cursor)).size).toBe(4)
        })
      })

      test("returns empty array for empty appends", async () => {
        await withBroker(async (broker) => {
          const records = await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [],
          })

          expect(records).toEqual([])
        })
      })

      test("rejects empty projectId and stream id", async () => {
        await withBroker(async (broker) => {
          await expect(
            appendRecords(broker, {
              projectId: "  ",
              stream: eventsStream,
              records: [{ payload: { ok: true } }],
            })
          ).rejects.toBeInstanceOf(BrokerError)

          await expect(
            appendRecords(broker, {
              projectId: "project-a",
              stream: { id: "  " },
              records: [{ payload: { ok: true } }],
            })
          ).rejects.toBeInstanceOf(BrokerError)
        })
      })

      test("rejects payloads that are not JSON values", async () => {
        await withBroker(async (broker) => {
          await expect(
            appendRecords(broker, {
              projectId: "project-a",
              stream: eventsStream,
              records: [
                {
                  payload: {
                    observedAt: new Date("2026-01-01T00:00:00.000Z"),
                  } as unknown as JsonValue,
                },
              ],
            })
          ).rejects.toBeInstanceOf(BrokerError)

          await expect(
            appendRecords(broker, {
              projectId: "project-a",
              stream: eventsStream,
              records: [{ payload: { value: Number.NaN } as unknown as JsonValue }],
            })
          ).rejects.toBeInstanceOf(BrokerError)
        })
      })

      test("requires streams to be ensured before appending records", async () => {
        await withBroker(async (broker) => {
          await expect(
            broker.append({
              projectId: "project-a",
              streamId: "missing",
              records: [{ payload: "one" }],
            })
          ).rejects.toBeInstanceOf(BrokerError)
        })
      })
    })

    describe("read", () => {
      test("reads records after an exclusive cursor", async () => {
        await withBroker(async (broker) => {
          const [first] = await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [
              { name: "one", payload: { value: 1 } },
              { name: "two", payload: { value: 2 } },
              { name: "three", payload: { value: 3 } },
            ],
          })

          const records = await readRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            afterCursor: first?.cursor,
          })

          expect(records.map((record) => record.name)).toEqual(["two", "three"])
        })
      })

      test("limits matching records after applying name filters", async () => {
        await withBroker(async (broker) => {
          await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [
              { name: "test.record", payload: { id: "room-1" } },
              { name: "telemetry.appended", payload: { id: "temp-1" } },
              { name: "test.record", payload: { id: "room-2" } },
            ],
          })

          const records = await readRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            names: ["test.record"],
            limit: 2,
          })

          expect(records.map((record) => record.payload)).toEqual([
            { id: "room-1" },
            { id: "room-2" },
          ])
        })
      })

      test("returns empty array for missing streams and non-positive limits", async () => {
        await withBroker(async (broker) => {
          await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [{ name: "test.record", payload: { id: "room-1" } }],
          })

          expect(
            await broker.read({
              projectId: "project-a",
              streamId: "missing",
            })
          ).toEqual({ records: [], cursor: undefined, hasMore: false })
          expect(
            await readRecords(broker, { projectId: "project-a", stream: eventsStream, limit: 0 })
          ).toEqual([])
          expect(
            await readRecords(broker, { projectId: "project-a", stream: eventsStream, limit: -1 })
          ).toEqual([])
        })
      })

      test("isolates projects and streams", async () => {
        await withBroker(async (broker) => {
          await appendRecords(broker, {
            projectId: "project-a",
            stream: { id: "stream-a" },
            records: [{ payload: { value: "a" } }],
          })
          await appendRecords(broker, {
            projectId: "project-b",
            stream: { id: "stream-a" },
            records: [{ payload: { value: "b" } }],
          })
          await appendRecords(broker, {
            projectId: "project-a",
            stream: { id: "stream-b" },
            records: [{ payload: { value: "c" } }],
          })

          expect(
            await payloads(
              readRecords(broker, { projectId: "project-a", stream: { id: "stream-a" } })
            )
          ).toEqual([{ value: "a" }])
          expect(
            await payloads(
              readRecords(broker, { projectId: "project-b", stream: { id: "stream-a" } })
            )
          ).toEqual([{ value: "b" }])
          expect(
            await payloads(
              readRecords(broker, { projectId: "project-a", stream: { id: "stream-b" } })
            )
          ).toEqual([{ value: "c" }])
        })
      })

      test("advances the page cursor when filters match no records", async () => {
        await withBroker(async (broker) => {
          const appended = await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [
              { name: "one", payload: 1 },
              { name: "two", payload: 2 },
            ],
          })

          const page = await broker.read({
            projectId: "project-a",
            streamId: eventsStream.id,
            names: ["missing"],
            limit: 1,
          })

          expect(page.records).toEqual([])
          expect(page.cursor).toBe(appended.at(-1)?.cursor)
          expect(page.hasMore).toBe(false)
        })
      })

      test("filters by record key before applying the page limit", async () => {
        await withBroker(async (broker) => {
          await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [
              { key: "sync:a", payload: "a1" },
              { key: "sync:b", payload: "b" },
              { key: "sync:a", payload: "a2" },
            ],
          })

          const page = await broker.read({
            projectId: "project-a",
            streamId: eventsStream.id,
            keys: ["sync:a"],
            limit: 2,
          })
          expect(page.records.map((record) => record.payload)).toEqual(["a1", "a2"])
        })
      })

      test("reports no forward page when only filtered-out records remain", async () => {
        await withBroker(async (broker) => {
          await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [
              { key: "target", payload: "match" },
              { key: "other", payload: "filtered-one" },
              { key: "other", payload: "filtered-two" },
            ],
          })

          const page = await broker.read({
            projectId: "project-a",
            streamId: eventsStream.id,
            keys: ["target"],
            limit: 1,
          })
          expect(page.records.map((record) => record.payload)).toEqual(["match"])
          expect(page.hasMore).toBe(false)
        })
      })

      test("reports no backward page when only filtered-out records remain", async () => {
        await withBroker(async (broker) => {
          await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [
              { key: "other", payload: "filtered-one" },
              { key: "other", payload: "filtered-two" },
              { key: "target", payload: "match" },
            ],
          })

          const page = await broker.tail({
            projectId: "project-a",
            streamId: eventsStream.id,
            keys: ["target"],
            limit: 1,
          })
          expect(page.records.map((record) => record.payload)).toEqual(["match"])
          expect(page.hasMore).toBe(false)
        })
      })

      test("tails recent records and paginates toward older history", async () => {
        await withBroker(async (broker) => {
          await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [1, 2, 3, 4, 5].map((payload) => ({ payload })),
          })

          const recent = await broker.tail({
            projectId: "project-a",
            streamId: eventsStream.id,
            limit: 2,
          })
          expect(recent.records.map((record) => record.payload)).toEqual([4, 5])
          expect(recent.hasMore).toBe(true)

          const older = await broker.tail({
            projectId: "project-a",
            streamId: eventsStream.id,
            beforeCursor: recent.cursor,
            limit: 2,
          })
          expect(older.records.map((record) => record.payload)).toEqual([2, 3])
          expect(older.hasMore).toBe(true)
        })
      })
    })

    describe("latestCursor", () => {
      test("returns undefined for missing and empty streams", async () => {
        await withBroker(async (broker) => {
          expect(
            await broker.latestCursor({ projectId: "project-a", streamId: "missing" })
          ).toBeUndefined()

          await broker.ensureStream({ projectId: "project-a", stream: eventsStream })
          expect(
            await broker.latestCursor({ projectId: "project-a", streamId: eventsStream.id })
          ).toBeUndefined()
        })
      })

      test("returns the newest retained record cursor", async () => {
        await withBroker(async (broker) => {
          const records = await appendRecords(broker, {
            projectId: "project-a",
            stream: retainedStream,
            records: [{ payload: "one" }, { payload: "two" }, { payload: "three" }],
          })

          expect(
            await broker.latestCursor({ projectId: "project-a", streamId: retainedStream.id })
          ).toBe(records.at(-1)?.cursor)
        })
      })
    })

    describe("subscribe", () => {
      // Removing awaited provider delivery makes the second callback enter before release.
      test("awaits async handlers without blocking publishers or other subscribers", async () => {
        await withBroker(async (broker) => {
          await broker.ensureStream({ projectId: "project-a", stream: eventsStream })
          let release!: () => void
          const blocked = new Promise<void>((resolve) => {
            release = resolve
          })
          const received: string[] = []
          const observer: string[] = []
          const unsubscribe = await broker.subscribe(
            { projectId: "project-a", streamId: eventsStream.id },
            async (records) => {
              received.push(...records.map((record) => String(record.payload)))
              await blocked
            }
          )
          const observe = await broker.subscribe(
            { projectId: "project-a", streamId: eventsStream.id },
            (records) => {
              observer.push(...records.map((record) => String(record.payload)))
            }
          )
          const wait = (predicate: () => boolean) =>
            waitUntil(predicate, {
              timeoutMs: subscriptionDeliveryTimeoutMs,
              intervalMs: subscriptionPollIntervalMs,
              message: "Async broker subscription did not progress",
            })
          try {
            if (subscriptionSetupMs > 0) await sleep(subscriptionSetupMs)
            await broker.append({
              projectId: "project-a",
              streamId: eventsStream.id,
              records: [{ payload: "one" }],
            })
            await wait(() => received.length === 1)
            await broker.append({
              projectId: "project-a",
              streamId: eventsStream.id,
              records: [{ payload: "two" }],
            })
            await wait(() => observer.length === 2)
            await sleep(30)
            expect(received).toEqual(["one"])
            release()
            await wait(() => received.length === 2)
            expect(received).toEqual(["one", "two"])
          } finally {
            release()
            unsubscribe()
            observe()
          }
        })
      })

      test("isolates rejected async handlers and permits appending from a handler", async () => {
        await withBroker(async (broker) => {
          await broker.ensureStream({ projectId: "project-a", stream: eventsStream })
          const received: string[] = []
          const unsubscribe = await broker.subscribe(
            { projectId: "project-a", streamId: eventsStream.id },
            async (records) => {
              for (const record of records) {
                received.push(String(record.payload))
                if (record.payload === "one") {
                  await broker.append({
                    projectId: "project-a",
                    streamId: eventsStream.id,
                    records: [{ payload: "two" }],
                  })
                  throw new Error("observer failure")
                }
              }
            }
          )
          try {
            if (subscriptionSetupMs > 0) await sleep(subscriptionSetupMs)
            await broker.append({
              projectId: "project-a",
              streamId: eventsStream.id,
              records: [{ payload: "one" }],
            })
            await waitUntil(() => received.length === 2, {
              timeoutMs: subscriptionDeliveryTimeoutMs,
              intervalMs: subscriptionPollIntervalMs,
              message: "Rejected async observer blocked later delivery",
            })
            expect(received).toEqual(["one", "two"])
          } finally {
            unsubscribe()
          }
        })
      })

      test("requires streams to be ensured before subscribing", async () => {
        await withBroker(async (broker) => {
          await expect(
            broker.subscribe({ projectId: "project-a", streamId: "missing" }, () => {})
          ).rejects.toBeInstanceOf(BrokerError)
        })
      })

      test("defaults to latest and receives only new records", async () => {
        await withBroker(async (broker) => {
          await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [{ name: "before", payload: { value: "before" } }],
          })

          const received: string[] = []
          await subscribeRecords(
            broker,
            { projectId: "project-a", stream: eventsStream },
            (records) => {
              received.push(...records.map((record) => String(record.payload)))
            }
          )
          if (subscriptionSetupMs > 0) {
            await sleep(subscriptionSetupMs)
          }

          await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [{ name: "after", payload: "after" }],
          })

          await waitUntil(() => received.length === 1, {
            timeoutMs: subscriptionDeliveryTimeoutMs,
            intervalMs: subscriptionPollIntervalMs,
            message: "Broker subscription did not receive the appended record",
          })
          expect(received).toEqual(["after"])
        })
      })

      test("can subscribe from earliest retained record", async () => {
        await withBroker(async (broker) => {
          await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [
              { name: "one", payload: "one" },
              { name: "two", payload: "two" },
            ],
          })

          const received: string[] = []
          await subscribeRecords(
            broker,
            { projectId: "project-a", stream: eventsStream, from: "earliest" },
            (records) => {
              received.push(...records.map((record) => String(record.payload)))
            }
          )
          if (subscriptionSetupMs > 0) {
            await sleep(subscriptionSetupMs)
          }

          await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [{ name: "three", payload: "three" }],
          })

          await waitUntil(() => received.length === 3, {
            timeoutMs: subscriptionDeliveryTimeoutMs,
            intervalMs: subscriptionPollIntervalMs,
            message: "Broker subscription did not receive retained plus live records",
          })
          expect(received).toEqual(["one", "two", "three"])
        })
      })

      test("can subscribe after a cursor and filter by name and key", async () => {
        await withBroker(async (broker) => {
          const [first] = await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [
              { name: "test.record", key: "other", payload: "one" },
              { name: "telemetry.appended", key: "target", payload: "two" },
              { name: "test.record", key: "target", payload: "three" },
            ],
          })

          const received: string[] = []
          await subscribeRecords(
            broker,
            {
              projectId: "project-a",
              stream: eventsStream,
              afterCursor: first?.cursor,
              names: ["test.record"],
              keys: ["target"],
            },
            (records) => {
              received.push(...records.map((record) => String(record.payload)))
            }
          )

          await waitUntil(() => received.length === 1, {
            timeoutMs: subscriptionDeliveryTimeoutMs,
            intervalMs: subscriptionPollIntervalMs,
            message: "Broker subscription did not replay matching records after cursor",
          })
          expect(received).toEqual(["three"])
        })
      })

      test("unsubscribe stops delivery", async () => {
        await withBroker(async (broker) => {
          const received: string[] = []
          const unsubscribe = await subscribeRecords(
            broker,
            { projectId: "project-a", stream: eventsStream },
            (records) => {
              received.push(...records.map((record) => String(record.payload)))
            }
          )
          if (subscriptionSetupMs > 0) {
            await sleep(subscriptionSetupMs)
          }

          await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [{ payload: "one" }],
          })

          await waitUntil(() => received.length === 1, {
            timeoutMs: subscriptionDeliveryTimeoutMs,
            intervalMs: subscriptionPollIntervalMs,
            message: "Broker subscription did not receive the first record before unsubscribe",
          })

          unsubscribe()
          await appendRecords(broker, {
            projectId: "project-a",
            stream: eventsStream,
            records: [{ payload: "two" }],
          })
          await sleep(Math.min(250, subscriptionDeliveryTimeoutMs))

          expect(received).toEqual(["one"])
        })
      })

      test("swallows handler errors", async () => {
        await withBroker(async (broker) => {
          const received: string[] = []
          await subscribeRecords(broker, { projectId: "project-a", stream: eventsStream }, () => {
            throw new Error("subscriber failed")
          })
          await subscribeRecords(
            broker,
            { projectId: "project-a", stream: eventsStream },
            (records) => {
              received.push(...records.map((record) => String(record.payload)))
            }
          )
          if (subscriptionSetupMs > 0) {
            await sleep(subscriptionSetupMs)
          }

          await expect(
            appendRecords(broker, {
              projectId: "project-a",
              stream: eventsStream,
              records: [{ payload: "one" }],
            })
          ).resolves.toHaveLength(1)
          await waitUntil(() => received.length === 1, {
            timeoutMs: subscriptionDeliveryTimeoutMs,
            intervalMs: subscriptionPollIntervalMs,
            message: "Broker subscription delivery stopped after another handler threw",
          })
          expect(received).toEqual(["one"])
        })
      })
    })

    describe("retention", () => {
      test("bounds retained history by bytes", async () => {
        await withBroker(async (broker) => {
          const stream = { id: "__byte_retained", retention: { maxBytes: 1_024 } }
          await broker.ensureStream({ projectId: "project-a", stream })

          await broker.append({
            projectId: "project-a",
            streamId: stream.id,
            records: ["one", "two", "three"].map((label) => ({
              name: label,
              payload: { label, body: "x".repeat(600) },
            })),
          })

          const records = await broker.read({
            projectId: "project-a",
            streamId: stream.id,
          })
          expect(records.records.length).toBeGreaterThan(0)
          expect(records.records.length).toBeLessThan(3)
          expect(records.records.at(-1)?.name).toBe("three")
        })
      })

      test("retains only the latest maxRecords", async () => {
        await withBroker(async (broker) => {
          await appendRecords(broker, {
            projectId: "project-a",
            stream: retainedStream,
            records: [{ payload: "one" }, { payload: "two" }, { payload: "three" }],
          })

          const records = await readRecords(broker, {
            projectId: "project-a",
            stream: retainedStream,
          })

          expect(records.map((record) => record.payload)).toEqual(["two", "three"])
        })
      })

      test("rejects resuming from a cursor that predates the retained range", async () => {
        await withBroker(async (broker) => {
          const [first] = await appendRecords(broker, {
            projectId: "project-a",
            stream: retainedStream,
            records: [
              { payload: "one" },
              { payload: "two" },
              { payload: "three" },
              { payload: "four" },
            ],
          })

          await expect(
            readRecords(broker, {
              projectId: "project-a",
              stream: retainedStream,
              afterCursor: first?.cursor,
            })
          ).rejects.toBeInstanceOf(BrokerError)

          await expect(
            broker.tail({
              projectId: "project-a",
              streamId: retainedStream.id,
              beforeCursor: first?.cursor,
            })
          ).rejects.toBeInstanceOf(BrokerError)

          // A resuming subscriber must be told the gap exists rather than silently fast-forwarded
          // to the oldest retained record, which would look like a complete stream. To prove this
          // still guards, drop the `assertCursorInRetainedRange` call from `subscribe` in
          // `broker/in-memory.ts` (or from `nats-broker.ts`) and only this expectation fails.
          await expect(
            broker.subscribe(
              {
                projectId: "project-a",
                streamId: retainedStream.id,
                afterCursor: first?.cursor,
              },
              () => undefined
            )
          ).rejects.toBeInstanceOf(BrokerError)
        })
      })

      // Removal proof: keep a stream's first retention in `ensureStream` (the in-memory broker's
      // `getOrCreateStream`, Redis's ensure script, or NATS's `ensureStream`); every record stays.
      test("applies a limit added to an existing stream", async () => {
        await withBroker(async (broker) => {
          const stream = { id: "__capped_later" }
          const record = (label: string) => ({ payload: { label, body: "x".repeat(600) } })
          const [first] = await appendRecords(broker, {
            projectId: "project-a",
            stream,
            records: [record("one"), record("two"), record("three")],
          })

          await appendRecords(broker, {
            projectId: "project-a",
            stream: { ...stream, retention: { maxBytes: 1_024 } },
            records: [record("four")],
          })

          const retained = await broker.read({ projectId: "project-a", streamId: stream.id })
          expect(retained.records.length).toBeLessThan(4)
          expect(retained.records.at(-1)?.payload).toMatchObject({ label: "four" })
          const expired = await broker
            .read({ projectId: "project-a", streamId: stream.id, afterCursor: first?.cursor })
            .catch((error) => error)
          expect(expired).toBeInstanceOf(BrokerError)
        })
      })

      // Removal proof: drop the `onTrimmed` call from the provider's subscription (the in-memory
      // broker's `skipTrimmed`, Redis's `reportTrim`, or NATS's `TrimWatch`); the records
      // retention discarded under the busy subscriber are missed without a word. NATS passes it
      // either way, because the client prefetches the records before retention drops them; its
      // e2e suite drives the backlog that makes the check reachable.
      test("tells a subscriber that retention passed it, and keeps delivering", async () => {
        await withBroker(async (broker) => {
          const stream = { id: "__trimmed", retention: { maxRecords: 2 } }
          await broker.ensureStream({ projectId: "project-a", stream })
          let release!: () => void
          const busy = new Promise<void>((resolve) => {
            release = resolve
          })
          const delivered: string[] = []
          const trims: string[] = []
          const unsubscribe = await broker.subscribe(
            { projectId: "project-a", streamId: stream.id },
            async (records) => {
              delivered.push(...records.map((record) => String(record.payload)))
              await busy
            },
            { onTrimmed: (trim) => trims.push(trim.lastTrimmedCursor) }
          )
          const wait = (predicate: () => boolean) =>
            waitUntil(predicate, {
              timeoutMs: subscriptionDeliveryTimeoutMs,
              intervalMs: subscriptionPollIntervalMs,
              message: "Trimmed broker subscription did not progress",
            })
          try {
            if (subscriptionSetupMs > 0) await sleep(subscriptionSetupMs)
            const append = (payload: string) =>
              broker.append({
                projectId: "project-a",
                streamId: stream.id,
                records: [{ payload }],
              })
            await append("one")
            await wait(() => delivered.length === 1)
            for (const payload of ["two", "three", "four", "five"]) await append(payload)
            release()
            await wait(() => delivered.includes("five"))

            // A provider that fetched records ahead delivers them; any it missed, it reported.
            const missed = ["two", "three", "four"].filter(
              (payload) => !delivered.includes(payload)
            )
            expect(missed.length === 0 || trims.length > 0).toBe(true)
            expect(delivered.slice(-2)).toEqual(["four", "five"])
          } finally {
            release()
            unsubscribe()
          }
        })
      })

      test("retains only records within maxAgeMs", async () => {
        await withBroker(async (broker) => {
          const stream = { id: "__age_retained", retention: { maxAgeMs } }
          await appendRecords(broker, {
            projectId: "project-a",
            stream,
            records: [{ payload: "old" }],
          })

          await sleep(maxAgeWaitMs)

          await appendRecords(broker, {
            projectId: "project-a",
            stream,
            records: [{ payload: "new" }],
          })

          const records = await readRecords(broker, { projectId: "project-a", stream })

          expect(records.map((record) => record.payload)).toEqual(["new"])
        })
      })
    })
  })
}

async function payloads(records: Promise<readonly BrokerRecord[]>): Promise<readonly unknown[]> {
  return (await records).map((record) => record.payload)
}

async function appendRecords(
  broker: Broker,
  params: {
    projectId: string
    stream: BrokerStreamDefinition
    records: readonly BrokerRecordInput[]
  }
): Promise<readonly BrokerRecord[]> {
  await broker.ensureStream({ projectId: params.projectId, stream: params.stream })
  return broker.append({
    projectId: params.projectId,
    streamId: params.stream.id,
    records: params.records,
  })
}

async function readRecords(
  broker: Broker,
  params: {
    projectId: string
    stream: BrokerStreamDefinition
    afterCursor?: string
    limit?: number
    names?: readonly string[]
    keys?: readonly string[]
  }
): Promise<readonly BrokerRecord[]> {
  await broker.ensureStream({ projectId: params.projectId, stream: params.stream })
  return (
    await broker.read({
      projectId: params.projectId,
      streamId: params.stream.id,
      afterCursor: params.afterCursor,
      limit: params.limit,
      names: params.names,
      keys: params.keys,
    })
  ).records
}

async function subscribeRecords(
  broker: Broker,
  params: {
    projectId: string
    stream: BrokerStreamDefinition
    from?: "latest" | "earliest"
    afterCursor?: string
    names?: readonly string[]
    keys?: readonly string[]
  },
  handler: (records: readonly BrokerRecord[]) => void
): Promise<() => void> {
  await broker.ensureStream({ projectId: params.projectId, stream: params.stream })
  return broker.subscribe(
    {
      projectId: params.projectId,
      streamId: params.stream.id,
      from: params.from,
      afterCursor: params.afterCursor,
      names: params.names,
      keys: params.keys,
    },
    handler
  )
}
