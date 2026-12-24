import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { namespaceBroker } from "../src/branch-mode"
import { InMemoryBroker } from "../src/broker"
import { BrokerCursorExpiredError } from "../src/broker/errors"

const projectId = "memory"
const MINUTE = 60_000
const KB = 1024

beforeEach(() => jest.useFakeTimers())
afterEach(() => jest.useRealTimers())

/** What the broker holds, by stream. */
function held(broker: InMemoryBroker): Map<string, { readonly records: readonly unknown[] }> {
  const streams = Reflect.get(broker, "streams") as Map<
    string,
    { records: unknown[]; deduped: Map<string, unknown> }
  >
  return new Map([...streams].map(([key, stream]) => [key.split("\0")[1]!, stream]))
}

function retainedBytes(broker: InMemoryBroker): number {
  return [...held(broker).values()].reduce(
    (total, { records }) => total + Buffer.byteLength(JSON.stringify(records)),
    0
  )
}

async function write(
  broker: InMemoryBroker,
  streamId: string,
  options: { readonly maxAgeMs?: number; readonly bytes?: number; readonly records?: number } = {}
) {
  const { maxAgeMs, bytes = 10, records = 1 } = options
  const retention = maxAgeMs === undefined ? {} : { retention: { maxAgeMs } }
  await broker.ensureStream({ projectId, stream: { id: streamId, ...retention } })

  return await broker.append({
    projectId,
    streamId,
    records: Array.from({ length: records }, (_, index) => ({
      payload: "x".repeat(bytes),
      idempotencyKey: `${streamId}:${index}:${Date.now()}`,
    })),
  })
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

describe("InMemoryBroker memory", () => {
  // Reproduce: drop `scheduleSweep` from `getOrCreateStream`; every stream stays until the process
  // restarts.
  test("an idle stream's records go at their age, and the stream with them", async () => {
    const broker = new InMemoryBroker()
    await write(broker, "short", { maxAgeMs: 5 * MINUTE })
    await write(broker, "long", { maxAgeMs: 60 * MINUTE })

    jest.advanceTimersByTime(4 * MINUTE)
    expect([...held(broker).keys()]).toEqual(["short", "long"])

    jest.advanceTimersByTime(2 * MINUTE)
    expect([...held(broker).keys()]).toEqual(["long"])

    jest.advanceTimersByTime(60 * MINUTE)
    expect(held(broker).size).toBe(0)
    // Nothing left to look at, so nothing left to wake the process for.
    expect(Reflect.get(broker, "sweepTimer")).toBeUndefined()
  })

  test("an empty stream stays while somebody follows it, and goes after", async () => {
    const broker = new InMemoryBroker()
    await broker.ensureStream({ projectId, stream: { id: "followed" } })
    const received: unknown[] = []
    const unsubscribe = await broker.subscribe({ projectId, streamId: "followed" }, (records) =>
      received.push(...records.map(({ payload }) => payload))
    )

    jest.advanceTimersByTime(60 * MINUTE)
    await broker.append({ projectId, streamId: "followed", records: [{ payload: "late" }] })
    await settle()
    expect(received).toEqual(["late"])

    unsubscribe()
    await write(broker, "followed", { maxAgeMs: MINUTE })
    jest.advanceTimersByTime(3 * MINUTE)
    expect(held(broker).size).toBe(0)
  })

  // Reproduce: drop the wait for `unused` from `sweep`; the append finds no stream.
  test("a stream just ensured is there for its first append", async () => {
    const broker = new InMemoryBroker()
    jest.advanceTimersByTime(1)
    await write(broker, "other")
    jest.advanceTimersByTime(29_999)
    await broker.ensureStream({ projectId, stream: { id: "run" } })
    jest.advanceTimersByTime(1)

    await broker.append({ projectId, streamId: "run", records: [{ payload: "first" }] })
    expect((await broker.read({ projectId, streamId: "run" })).records).toHaveLength(1)
  })

  // Reproduce: start `nextSequence` at 1 again for a stream made anew; the cursor is accepted and
  // the records below it are never delivered.
  test("a cursor of a stream that was forgotten, or of an earlier process, has expired", async () => {
    const broker = new InMemoryBroker()
    const [first] = await write(broker, "run", { maxAgeMs: MINUTE, records: 5 })
    jest.advanceTimersByTime(3 * MINUTE)
    expect(held(broker).size).toBe(0)

    for (const restarted of [broker, new InMemoryBroker()]) {
      await write(restarted, "run", { records: 2 })
      for (const operation of ["read", "subscribe"] as const) {
        const input = { projectId, streamId: "run", afterCursor: first!.cursor }
        const failure = await (operation === "read"
          ? restarted.read(input)
          : restarted.subscribe(input, () => undefined)
        ).catch((error: unknown) => error)
        expect(failure).toBeInstanceOf(BrokerCursorExpiredError)
      }
    }
  })

  // Reproduce: drop the check of the stream's end from `assertCursorInRetainedRange`; the reader
  // waits for that cursor and misses all that comes before it.
  test("a cursor given by a process that started later has expired", async () => {
    const broker = new InMemoryBroker()
    await write(broker, "run")
    jest.advanceTimersByTime(MINUTE)
    const [elsewhere] = await write(new InMemoryBroker(), "run")

    const failure = await broker
      .subscribe({ projectId, streamId: "run", afterCursor: elsewhere!.cursor }, () => undefined)
      .catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(BrokerCursorExpiredError)
  })

  // Reproduce: drop `applyMaxBytes` from `append`; every run stays.
  test("thousands of finished runs stay within the bound, the latest ones whole", async () => {
    const maxBytes = 4 * KB * KB
    const broker = new InMemoryBroker({ maxBytes })

    let most = 0
    for (let run = 0; run < 3_000; run += 1) {
      await write(broker, `run-${run}`, { maxAgeMs: 120 * MINUTE, records: 20, bytes: 100 })
      await write(broker, `run-${run}.steps`, { maxAgeMs: 1_440 * MINUTE, bytes: 8 * KB })
      if (run % 100 === 0) most = Math.max(most, retainedBytes(broker))
    }

    expect(most).toBeGreaterThan(maxBytes / 2)
    expect(most).toBeLessThan(maxBytes)
    expect(held(broker).get("run-2999")?.records).toHaveLength(20)
    expect(held(broker).get("run-2999.steps")?.records).toHaveLength(1)

    // The emptied ones are forgotten too: what is left is what still holds records.
    jest.advanceTimersByTime(2 * MINUTE)
    const left = [...held(broker).values()]
    expect(left.length).toBeLessThan(600)
    expect(left.every(({ records }) => records.length > 0)).toBe(true)
  })

  test("one stream larger than the bound loses its oldest records", async () => {
    const broker = new InMemoryBroker({ maxBytes: 100 * KB })
    const written = await write(broker, "run", { records: 50, bytes: 10 * KB })

    const { records } = await broker.read({ projectId, streamId: "run" })
    expect(records).toEqual(written.slice(-records.length))
    expect(records.length).toBeGreaterThan(5)
    expect(retainedBytes(broker)).toBeLessThan(100 * KB)
  })

  // Reproduce: keep a trimmed record's key in `drop`; the record it gives back stays in memory.
  test("a record that is gone is not kept by its key", async () => {
    const broker = new InMemoryBroker({ maxBytes: 100 * KB })
    await write(broker, "run", { records: 50, bytes: 10 * KB })

    const stream = held(broker).get("run") as unknown as {
      readonly records: readonly unknown[]
      readonly deduped: ReadonlyMap<string, unknown>
    }
    expect(stream.deduped.size).toBe(stream.records.length)
  })

  // Reproduce: drop `maxBytes: DELIVERY_MAX_BYTES` from `pump`; the first batch holds everything.
  test("a slow follower holds little, is told of the gap, and goes on after it", async () => {
    const maxBytes = 8 * KB * KB
    const broker = new InMemoryBroker({ maxBytes })
    await broker.ensureStream({ projectId, stream: { id: "run" } })

    const handling = Promise.withResolvers<void>()
    const trims: string[] = []
    const batches: string[][] = []
    const unsubscribe = await broker.subscribe(
      { projectId, streamId: "run" },
      async (records) => {
        batches.push(records.map(({ cursor }) => cursor))
        await handling.promise
      },
      { onTrimmed: ({ lastTrimmedCursor }) => trims.push(lastTrimmedCursor) }
    )

    const written: string[] = []
    for (let batch = 0; batch < 5; batch += 1) {
      const records = await write(broker, "run", { records: 40, bytes: 100 * KB })
      written.push(...records.map(({ cursor }) => cursor))
      jest.advanceTimersByTime(1)
    }
    expect(batches).toHaveLength(1)
    expect(batches[0]!.length).toBeLessThanOrEqual(11)
    expect(retainedBytes(broker)).toBeLessThan(maxBytes)

    handling.resolve()
    for (let tries = 0; tries < 100 && batches.at(-1)?.at(-1) !== written.at(-1); tries += 1) {
      await settle()
    }
    unsubscribe()

    const delivered = batches.flat()
    const gapEnd = written.indexOf(trims[0]!)
    expect(trims).toHaveLength(1)
    expect(delivered).toEqual([...batches[0]!, ...written.slice(gapEnd + 1)])
  })

  // Reproduce: drop `constructor` in branch-mode/transport.ts, and `sixb check` says "Object".
  test("a branch's broker goes by the name of the project's", () => {
    expect(namespaceBroker(new InMemoryBroker(), "a-branch").constructor.name).toBe(
      "InMemoryBroker"
    )
  })

  // Reproduce: drop `options` from `subscribe` in branch-mode/transport.ts.
  test("a branch's follower is told of a gap too", async () => {
    const broker = namespaceBroker(new InMemoryBroker({ maxBytes: 2 * KB }), "a-branch")
    const stream = { id: "run" }
    await broker.ensureStream({ projectId, stream })
    const append = () =>
      broker.append({ projectId, streamId: "run", records: [{ payload: "x".repeat(KB) }] })

    const handling = Promise.withResolvers<void>()
    const trimmed = Promise.withResolvers<void>()
    const unsubscribe = await broker.subscribe(
      { projectId, streamId: "run" },
      () => handling.promise,
      { onTrimmed: () => trimmed.resolve() }
    )
    for (let record = 0; record < 5; record += 1) await append()

    handling.resolve()
    const told = await Promise.race([
      trimmed.promise.then(() => true),
      settle()
        .then(settle)
        .then(() => false),
    ])
    expect(told).toBe(true)
    unsubscribe()
  })

  test("the bound must be a positive integer", () => {
    for (const maxBytes of [0, -1, 1.5, Number.NaN]) {
      expect(() => new InMemoryBroker({ maxBytes })).toThrow("maxBytes")
    }
  })
})
