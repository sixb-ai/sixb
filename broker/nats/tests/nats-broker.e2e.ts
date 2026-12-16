import { describe, expect, test } from "bun:test"
import { runBrokerContractSuite } from "@sixb/core/testing"
import { createTestBroker } from "./helpers"

runBrokerContractSuite("NatsBroker", {
  createBroker: async () => createTestBroker().broker,
  teardown: async (broker) => {
    await broker.close()
  },
  // JetStream expires records on a server timer that lags maxAgeMs: waits of maxAgeMs + 200ms
  // failed locally while +300ms passed, so this keeps a wider margin.
  maxAgeMs: 200,
  maxAgeWaitMs: 700,
  // subscribe() resolves once its ordered consumer exists, so no setup wait is needed.
  subscriptionDeliveryTimeoutMs: 5_000,
  subscriptionPollIntervalMs: 25,
})

describe("NatsBroker", () => {
  // Bypass resolveStream() in ensureStream() to reproduce the failed count/byte assertions.
  test("applies configured retention only to the named streams", async () => {
    const { broker, projectId, cleanup } = createTestBroker({
      streamRetention: {
        __events: { maxRecords: 2 },
        __bytes: { maxBytes: 1024 },
      },
    })
    try {
      for (const id of ["__events", "__logs", "__bytes"]) {
        await broker.ensureStream({ projectId, stream: { id, retention: { maxRecords: 10 } } })
        const appended = await broker.append({
          projectId,
          streamId: id,
          records: Array.from({ length: 10 }, (_, n) => ({
            payload: { n, text: "x".repeat(256) },
          })),
        })
        const { records } = await broker.read({ projectId, streamId: id })
        if (id === "__events") expect(records).toEqual(appended.slice(-2))
        else if (id === "__logs") expect(records).toEqual(appended)
        else {
          expect(records.length).toBeGreaterThan(0)
          expect(records.length).toBeLessThan(10)
          expect(records).toEqual(appended.slice(-records.length))
        }
      }
    } finally {
      await cleanup()
    }
  })

  // The shared contract's busy subscriber fits in the client's prefetch, so JetStream hands it every
  // record before retention discards one. Past the prefetch, records go unseen.
  // Removal proof: drop the `onTrimmed` call from `TrimWatch`; no trim is reported.
  test("tells a subscriber when records past its prefetch were discarded", async () => {
    const { broker, projectId, cleanup } = createTestBroker()
    const stream = { id: "__trimmed_past_prefetch", retention: { maxRecords: 2 } }
    let release!: () => void
    const busy = new Promise<void>((resolve) => {
      release = resolve
    })
    const delivered: number[] = []
    const trims: string[] = []
    try {
      await broker.ensureStream({ projectId, stream })
      const unsubscribe = await broker.subscribe(
        { projectId, streamId: stream.id },
        async (records) => {
          delivered.push(...records.map((record) => Number(record.payload)))
          await busy
        },
        { onTrimmed: (trim) => trims.push(trim.lastTrimmedCursor) }
      )
      const append = (from: number, count: number) =>
        broker.append({
          projectId,
          streamId: stream.id,
          records: Array.from({ length: count }, (_, n) => ({ payload: from + n })),
        })
      await append(0, 1)
      await waitUntil(() => delivered.length === 1, 5_000)
      await append(1, 300)
      release()
      await waitUntil(() => delivered.includes(300), 5_000)
      unsubscribe()

      expect(delivered.length).toBeLessThan(301)
      expect(trims.length).toBeGreaterThan(0)
    } finally {
      release()
      await cleanup()
    }
  })

  // A filtered consumer is never handed the other types' messages, so it jumps over them. When
  // retention discarded them, the jump is no gap of its own.
  // Removal proof: drop the `waited` check from `TrimWatch`; the jump over discarded `other`
  // records is reported.
  test("does not tell a caught-up subscriber of other types' records retention discarded", async () => {
    const { broker, projectId, cleanup } = createTestBroker()
    const stream = { id: "__trimmed_other_types", retention: { maxRecords: 2 } }
    const delivered: number[] = []
    const trims: string[] = []
    try {
      await broker.ensureStream({ projectId, stream })
      const unsubscribe = await broker.subscribe(
        { projectId, streamId: stream.id, names: ["wanted"] },
        (records) => {
          delivered.push(...records.map((record) => Number(record.payload)))
        },
        { onTrimmed: (trim) => trims.push(trim.lastTrimmedCursor) }
      )
      const append = (name: string, payloads: readonly number[]) =>
        broker.append({
          projectId,
          streamId: stream.id,
          records: payloads.map((payload) => ({ name, payload })),
        })
      await append("wanted", [0])
      await waitUntil(() => delivered.length === 1, 5_000)
      await append("other", [1, 2, 3, 4, 5])
      await append("wanted", [6])
      await waitUntil(() => delivered.length === 2, 5_000)
      unsubscribe()

      expect(delivered).toEqual([0, 6])
      expect(trims).toEqual([])
    } finally {
      await cleanup()
    }
  })

  test("close drains active subscriptions and rejects later operations", async () => {
    const { broker, projectId } = createTestBroker()
    const stream = { id: "__events" }
    const received: unknown[] = []

    await broker.ensureStream({ projectId, stream })
    await broker.subscribe({ projectId, streamId: stream.id }, (records) => {
      received.push(...records.map((record) => record.payload))
    })

    await broker.append({
      projectId,
      streamId: stream.id,
      records: [{ name: "test.record", payload: { id: "room-before-close" } }],
    })
    await waitUntil(() => received.length === 1, 5_000)

    await broker.close()
    await expect(broker.close()).resolves.toBeUndefined()
    await expect(
      broker.append({
        projectId,
        streamId: stream.id,
        records: [{ name: "test.record", payload: { id: "room-after-close" } }],
      })
    ).rejects.toThrow("broker has been closed")

    expect(received).toEqual([{ id: "room-before-close" }])
  })
})

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) {
      return
    }
    await Bun.sleep(25)
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}
