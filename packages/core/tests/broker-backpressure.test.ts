import { expect, test } from "bun:test"
import { getEventListeners } from "node:events"
import { InMemoryBroker } from "../src/broker"
import { waitForSubscriber } from "../src/broker/subscriber"

test("completed deliveries do not retain abort listeners", async () => {
  const controller = new AbortController()
  for (let i = 0; i < 1000; i++) await waitForSubscriber(Promise.resolve(), controller.signal)
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  await expect(
    waitForSubscriber(Promise.reject(new Error("rejected")), controller.signal)
  ).rejects.toThrow("rejected")
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
})

// Revert InMemoryBroker's cursor pump / the event wrapper's returned promise to reproduce failures.
test("retained replay is bounded and publishers do not wait for subscribers", async () => {
  const broker = new InMemoryBroker()
  await broker.ensureStream({ projectId: "test", stream: { id: "test" } })
  await broker.append({
    projectId: "test",
    streamId: "test",
    records: Array.from({ length: 1000 }, (_, payload) => ({ payload })),
  })
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let received = 0
  const caughtUp = Promise.withResolvers<void>()
  const unsubscribe = await broker.subscribe(
    { projectId: "test", streamId: "test", from: "earliest" },
    async (records) => {
      received += records.length
      if (received === 1001) caughtUp.resolve()
      await gate
    }
  )
  try {
    await broker.append({ projectId: "test", streamId: "test", records: [{ payload: "live" }] })
    expect(received).toBeGreaterThan(0)
    expect(received).toBeLessThanOrEqual(100)
    release()
    await caughtUp.promise
  } finally {
    release()
    unsubscribe()
  }
})
