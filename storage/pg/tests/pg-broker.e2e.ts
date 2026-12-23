import { afterEach, describe, expect, test } from "bun:test"
import { connect, createServer, type Server } from "node:net"
import { type Broker, BrokerCursorExpiredError } from "@sixb/core/broker"
import { runBrokerContractSuite } from "@sixb/core/testing"
import { PostgresBroker, PostgresStorage } from "../src"
import { createPgClient, type SQL } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

const storages = new WeakMap<PostgresBroker, PostgresStorage>()

runBrokerContractSuite<PostgresBroker>("PostgresBroker", {
  createBroker: async () => {
    const { storage } = await createTestStorage()
    const broker = new PostgresBroker(storage)
    storages.set(broker, storage)
    return broker
  },
  teardown: async (broker) => {
    broker.close()
    const storage = storages.get(broker)
    if (storage) await disposeTestStorage(storage)
  },
  maxAgeMs: 300,
  maxAgeWaitMs: 400,
  subscriptionDeliveryTimeoutMs: 5_000,
  subscriptionPollIntervalMs: 5,
})

/** Stands between a pool and the server. `answer` says what becomes of what the server sends. */
async function startProxy(
  connectionString: string,
  answer: (sent: string) => "pass" | "drop" | "cut"
): Promise<{ server: Server; connectionString: string }> {
  const target = new URL(connectionString)
  const server = createServer((client) => {
    const upstream = connect(Number(target.port || 5432), target.hostname)
    let sent = ""
    client.on("data", (data) => {
      sent += data.toString("latin1")
      upstream.write(data)
    })
    upstream.on("data", (data) => {
      const action = answer(sent)
      if (action === "pass") client.write(data)
      if (action === "cut") client.destroy()
    })
    client.on("error", () => {}).on("close", () => upstream.destroy())
    upstream.on("error", () => {}).on("close", () => client.destroy())
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))

  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("The proxy has no port.")
  const proxied = new URL(connectionString)
  proxied.host = `127.0.0.1:${address.port}`
  return { server, connectionString: proxied.toString() }
}

describe("PostgresBroker streams", () => {
  const projectId = "project-a"
  const streamId = "agent.run-1"
  let storage: PostgresStorage
  let connection: { connectionString: string; schemaName: string }
  let sql: SQL
  const brokers: PostgresBroker[] = []
  const cleanups: (() => unknown)[] = []

  function openBroker(): PostgresBroker {
    const broker = new PostgresBroker(storage)
    brokers.push(broker)
    return broker
  }

  async function start(): Promise<PostgresBroker> {
    const created = await createTestStorage()
    storage = created.storage
    connection = created
    sql = createPgClient({ ...created, max: 1 })
    return openBroker()
  }

  async function append(broker: Broker, payload: string, maxAgeMs = 3_600_000) {
    await broker.ensureStream({ projectId, stream: { id: streamId, retention: { maxAgeMs } } })
    const [record] = await broker.append({ projectId, streamId, records: [{ payload }] })
    return record!
  }

  /** A broker of another process, whose connections all pass through a proxy. */
  async function openProxied(answer: Parameters<typeof startProxy>[1]): Promise<PostgresBroker> {
    const proxy = await startProxy(connection.connectionString, answer)
    const proxied = new PostgresStorage({
      connectionString: proxy.connectionString,
      schemaName: connection.schemaName,
      shutdownTimeoutMillis: 100,
    })
    cleanups.push(
      () => proxied.close(),
      () => proxy.server.close()
    )
    const broker = new PostgresBroker(proxied)
    brokers.push(broker)
    return broker
  }

  afterEach(async () => {
    for (const broker of brokers.splice(0)) broker.close()
    for (const cleanup of cleanups.splice(0)) await cleanup()
    await sql.end()
    await disposeTestStorage(storage)
  })

  test("an append elsewhere forgets idle streams alone, and what follows is another stream", async () => {
    const broker = await start()
    const old = await append(broker, "old")
    const told: string[] = []
    const delivered = new Promise<unknown>((resolve) => {
      void broker.subscribe(
        { projectId, streamId, afterCursor: old.cursor },
        ([record]) => resolve(record?.payload),
        { onTrimmed: () => told.push("trimmed") }
      )
    })

    await sql`UPDATE broker_streams SET appended_at = now() - interval '2 hours'
      WHERE stream_id = ${streamId}`
    // Another process: its first append looks for idle streams.
    const other = openBroker()
    await other.ensureStream({ projectId, stream: { id: "live", retention: { maxAgeMs: 60_000 } } })
    await other.append({ projectId, streamId: "live", records: [{ payload: "kept" }] })
    let left = await sql`SELECT stream_id FROM broker_streams`
    while (left.length > 1) left = await sql`SELECT stream_id FROM broker_streams`
    const records = await sql`SELECT payload FROM broker_records`
    await append(broker, "new")

    expect(left.map(({ stream_id }) => stream_id)).toEqual(["live"])
    expect(records.map(({ payload }) => payload)).toEqual(['"kept"'])
    expect(await delivered).toBe("new")
    expect(told).toEqual(["trimmed"])
    const read = broker.read({ projectId, streamId, afterCursor: old.cursor })
    expect(await read.catch((error) => error)).toBeInstanceOf(BrokerCursorExpiredError)
  })

  // Without the wait in `whenReachable` the append fails; without a key of the broker's own for a
  // record that has none, it is stored twice.
  test("an append whose answer was lost with its connection is sent again, and stored once", async () => {
    await start()
    let lost = 0
    const broker = await openProxied((sent) => {
      if (lost > 0 || !sent.includes("only once")) return "pass"
      lost += 1
      return "cut"
    })

    const record = await append(broker, "only once")

    expect(lost).toBe(1)
    expect(record.payload).toBe("only once")
    expect([...(await sql`SELECT position::int, payload FROM broker_records`)]).toEqual([
      { position: 1, payload: '"only once"' },
    ])
  })

  // Return early from `FollowedStreams.look` to see it fail.
  test("a subscription finds what no notification told it of", async () => {
    await start()
    const deaf = await openProxied((sent) => (/listen "/i.test(sent) ? "drop" : "pass"))
    await append(deaf, "before")
    const delivered = new Promise<unknown>((resolve) => {
      void deaf.subscribe({ projectId, streamId, from: "earliest" }, (records) => {
        if (records.at(-1)?.payload === "after") resolve(records.at(-1)?.payload)
      })
    })

    await append(brokers[0]!, "after")

    expect(await delivered).toBe("after")
  })

  // Take the loop out of `close` to see it fail.
  test("a closed broker delivers nothing more, while its storage goes on", async () => {
    const open = await start()
    const closed = openBroker()
    await append(closed, "first")
    const heard: unknown[] = []
    const heardByClosed: unknown[] = []
    const subscription = { projectId, streamId, from: "latest" } as const
    await closed.subscribe(subscription, (records) => heardByClosed.push(...records))
    let wake = () => {}
    await open.ensureStream({ projectId, stream: { id: streamId, retention: {} } }).then(() =>
      open.subscribe(subscription, (records) => {
        heard.push(...records.map(({ payload }) => payload))
        wake()
      })
    )

    closed.close()
    // The second is sent once the first was heard: by then a live subscription would have it too.
    for (const payload of ["second", "third", "fourth"]) {
      const next = new Promise<void>((resolve) => {
        wake = resolve
      })
      await append(open, payload)
      await next
    }

    expect(heard).toEqual(["second", "third", "fourth"])
    expect(heardByClosed).toEqual([])
  })

  // Remove `SET enable_seqscan = off` from either function of migration 157 to see it fail.
  test("a plan made while the tables were empty never scans them", async () => {
    await start()
    await sql`VACUUM ANALYZE broker_streams, broker_records`

    const scans = await sql.begin(async (tx) => {
      await tx`SELECT * FROM append_broker_records(${projectId}, ${streamId}, 60000, 10, 1000,
        ARRAY['n'], ARRAY['k'], ARRAY['1'], ARRAY['once'])`
      await tx`SELECT * FROM read_broker_records(${projectId}, ${streamId}, 0, 10, false)`
      return tx`SELECT relname, seq_scan::int FROM pg_stat_xact_user_tables
        WHERE relname LIKE 'broker_%' ORDER BY relname`
    })

    expect([...scans]).toEqual([
      { relname: "broker_records", seq_scan: 0 },
      { relname: "broker_streams", seq_scan: 0 },
    ])
  })
})
