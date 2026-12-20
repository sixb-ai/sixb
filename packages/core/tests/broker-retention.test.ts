import { expect, test } from "bun:test"
import { InMemoryBroker } from "../src"
import { BrokerError } from "../src/broker"

test("broker retention rejects invalid limits before use", () => {
  for (const field of ["maxAgeMs", "maxRecords", "maxBytes"] as const)
    for (const value of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])
      expect(() => new InMemoryBroker({ streamRetention: { live: { [field]: value } } })).toThrow(
        BrokerError
      )
  expect(() => new InMemoryBroker({ streamRetention: { " ": { maxRecords: 1 } } })).toThrow(
    BrokerError
  )
})

test("broker overrides are scoped by stream and preserve omitted stream limits", async () => {
  const broker = new InMemoryBroker({ streamRetention: { live: { maxRecords: 2 } } })
  for (const projectId of ["first", "second"]) {
    for (const id of ["live", "other"]) {
      await broker.ensureStream({ projectId, stream: { id, retention: { maxRecords: 5 } } })
      await broker.append({
        projectId,
        streamId: id,
        records: [1, 2, 3, 4].map((payload) => ({ payload })),
      })
      expect((await broker.read({ projectId, streamId: id })).records).toHaveLength(
        id === "live" ? 2 : 4
      )
    }
  }
  // Supplying an age override must not remove the stream's original count cap.
  const ageOnly = new InMemoryBroker({ streamRetention: { custom: { maxAgeMs: 60_000 } } })
  await ageOnly.ensureStream({
    projectId: "test",
    stream: { id: "custom", retention: { maxRecords: 1 } },
  })
  await ageOnly.append({
    projectId: "test",
    streamId: "custom",
    records: [{ payload: 1 }, { payload: 2 }],
  })
  expect(
    (await ageOnly.read({ projectId: "test", streamId: "custom" })).records.map((r) => r.payload)
  ).toEqual([2])
})
