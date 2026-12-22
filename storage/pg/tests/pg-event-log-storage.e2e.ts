import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { type EventCursor, type EventLogEntry, StorageCursorExpiredError } from "@sixb/core/storage"
import { runEventLogStorageContractSuite } from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createPgClient, type SQL, type SQLClient } from "../src/pg-client"
import { PgEventLogStorage } from "../src/pg-event-log-storage"
import { createTestStorage, disposeTestStorage, type TestStorage, waitForLockWait } from "./helpers"

/** The batches one transaction places, in the storage. */
const PLACE_BATCHES = 10_000

const tests = new Map<PostgresStorage, TestStorage>()

runEventLogStorageContractSuite("PostgresStorage", {
  createStorage: async () => {
    const test = await createTestStorage()
    tests.set(test.storage, test)
    return test.storage
  },
  cleanup: async (storage) => {
    tests.delete(storage)
    await disposeTestStorage(storage)
  },
  elapse: async (storage, ms) => {
    const test = tests.get(storage)
    if (!test) throw new Error("[Test] Unknown storage.")

    const sql = createPgClient({ ...test, max: 1 })
    try {
      await sql`
        UPDATE event_log_placements SET committed_at = committed_at - ${ms} * interval '1 millisecond'
      `
    } finally {
      await sql.end()
    }
  },
})

describe("PostgresStorage event log, with several transactions at once", () => {
  const projectId = "concurrent-events"

  let own: TestStorage
  let sql: SQL

  beforeEach(async () => {
    own = await createTestStorage()
    sql = createPgClient({ ...own, max: 5 })
  })

  afterEach(async () => {
    await sql.end({ timeout: 1 })
    await disposeTestStorage(own.storage)
  })

  const event = (type: string, idempotencyKey?: string): EventLogEntry => ({
    type,
    key: "Order:1",
    event: { type },
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  })

  const append = (...events: readonly EventLogEntry[]) =>
    own.storage.events.append({ projectId, events })

  /** Reads to the end, and returns where that was. */
  async function follow(after?: EventCursor) {
    const types: string[] = []
    let cursor = after
    for (;;) {
      const page = await own.storage.events.read({
        projectId,
        limit: 7,
        ...(cursor === undefined ? {} : { after: cursor }),
      })
      types.push(...page.events.map(({ type }) => type))
      cursor = page.cursor
      if (!page.hasMore) return { types, cursor }
    }
  }

  /** A transaction that appended its events and stays open until `commit`. */
  async function openTransaction(storage: PostgresStorage, ...events: readonly EventLogEntry[]) {
    const appended = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const committed = storage.transaction(async (tx) => {
      await tx.events.append({ projectId, events })
      appended.resolve()
      await released.promise
    })

    await Promise.race([appended.promise, committed])
    return {
      commit: () => {
        released.resolve()
        return committed
      },
      rollBack: () => {
        released.reject(new Error("rolled back"))
        return committed.catch(() => undefined)
      },
    }
  }

  /** Adds a trigger that waits inside the transaction that fires it, until the gate opens. */
  async function pauseOn(trigger: string): Promise<{ open(): Promise<void> }> {
    await sql.unsafe(`
      CREATE TABLE pauses (id INTEGER);
      CREATE FUNCTION pause() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(42);
        RETURN NULL;
      END $$;
      ${trigger} EXECUTE FUNCTION pause();
    `)
    const gate = await sql.reserve()
    await gate`SELECT pg_advisory_lock(42)`

    return {
      open: async () => {
        await gate`SELECT pg_advisory_unlock(42)`
        gate.release()
      },
    }
  }

  /** An event whose process died between its commit and its announcement, and that nobody read. */
  const insert = (tx: SQLClient, type: string) => tx`
    INSERT INTO event_log (project_id, batch, rank, type, key, event, batch_bytes)
    VALUES (${projectId}, nextval('event_log_batches'), 1, ${type}, 'Order:1', '{}', 2)
  `

  // Reproduce: give the position when the event is inserted, not once it is read. `slow` then has
  // the smaller one, and a reader past `fast` never receives it.
  test("a transaction still open delays no other, and a reader past them receives it after", async () => {
    const start = await own.storage.events.end({ projectId })
    const slow = await openTransaction(own.storage, event("slow-1"), event("slow-2"))

    await append(event("fast"))
    const first = await follow(start)
    await slow.commit()
    const second = await follow(first.cursor)

    expect(first.types).toEqual(["fast"])
    expect(second.types).toEqual(["slow-1", "slow-2"])
  })

  // Reproduce: read only below the server's oldest running transaction; nothing is read until the
  // other database's transaction ends.
  test("a transaction that writes in another database of the server delays nobody", async () => {
    const other = await createTestStorage()
    try {
      const elsewhere = await openTransaction(other.storage, event("elsewhere"))

      await append(event("1"))
      await own.storage.transaction((tx) => tx.events.append({ projectId, events: [event("2")] }))
      const read = await follow()
      await elsewhere.commit()

      expect(read.types).toEqual(["1", "2"])
    } finally {
      await disposeTestStorage(other.storage)
    }
  })

  // Reproduce: draw the ticket when the event is inserted, or order by `batch`. `waiting` then comes
  // before the change it waited for.
  test("a transaction that appended, then waited for another one's row, comes after it", async () => {
    await sql`CREATE TABLE edited (id INTEGER PRIMARY KEY)`
    await sql`INSERT INTO edited VALUES (1)`
    const first = await sql.reserve()
    const second = await sql.reserve()
    await first`BEGIN`
    await first`SELECT * FROM edited FOR UPDATE`

    await second`BEGIN`
    await insert(second, "waiting")
    const waited = second`SELECT * FROM edited FOR UPDATE`.execute()
    await waitForLockWait(own.connectionString, waited)
    await insert(first, "waited-for")
    await first`COMMIT`
    await waited
    await second`COMMIT`

    first.release()
    second.release()
    expect((await follow()).types).toEqual(["waited-for", "waiting"])
  })

  // Holds a first transaction inside its COMMIT, after it drew its ticket. Reproduce: go on from the
  // largest ticket read instead of a position. The reader past `next` never receives `held`.
  test("a commit that ends long after it drew its ticket holds back nobody, and is read after", async () => {
    const gate = await pauseOn(
      "CREATE CONSTRAINT TRIGGER paused AFTER INSERT ON pauses DEFERRABLE INITIALLY DEFERRED FOR EACH ROW"
    )
    const held = sql.begin(async (tx) => {
      await insert(tx, "held")
      await tx`INSERT INTO pauses VALUES (1)`
    })
    await waitForLockWait(own.connectionString, held)

    await append(event("next"))
    const during = await follow()
    await gate.open()
    await held
    const after = await follow(during.cursor)

    expect(during.types).toEqual(["next"])
    expect(after.types).toEqual(["held"])
  })

  // `late` drew its ticket before the others and is visible once the first reader has placed them.
  // Reproduce: drop the lock in `place_event_batches`, or `SET TRANSACTION`. The second reader then
  // works from what it saw before the first one committed, and fails.
  test("two readers that place events at once give no position twice, whatever the isolation", async () => {
    const database = new URL(own.connectionString).pathname.slice(1)
    await sql.unsafe(
      `ALTER DATABASE ${database} SET default_transaction_isolation = 'repeatable read'`
    )
    const gate = await pauseOn(
      "CREATE TRIGGER paused AFTER UPDATE ON event_log_placements FOR EACH STATEMENT"
    )
    await insert(sql, "1")
    await insert(sql, "2")

    const first = follow()
    await waitForLockWait(own.connectionString, first)
    await sql.begin(async (tx) => {
      await tx`SELECT set_config('sixb.event_log_ticket', '0', true)`
      await insert(tx, "late")
    })
    const second = follow()
    await waitForLockWait(own.connectionString, second, 2)
    await gate.open()

    expect((await second).types).toEqual(["1", "2", "late"])
    expect((await first).types.slice(0, 2)).toEqual(["1", "2"])
  })

  test("a reader killed while it places events leaves them to the next one", async () => {
    const gate = await pauseOn(
      "CREATE TRIGGER paused AFTER UPDATE ON event_log_placements FOR EACH STATEMENT"
    )
    await insert(sql, "1")
    await insert(sql, "2")

    const killed = follow().catch((error: unknown) => error)
    await waitForLockWait(own.connectionString, killed)
    const next = follow()
    await waitForLockWait(own.connectionString, next, 2)
    await sql`
      SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE query LIKE 'CALL place_event_batches%' AND pid IN (
        SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted
      )
    `
    expect(await killed).toBeInstanceOf(Error)
    await gate.open()

    expect((await next).types).toEqual(["1", "2"])
  })

  // One connection that has read an almost empty log keeps the plans it made then. Reproduce: let
  // `place_event_batches` place everything in one transaction, which then wrote it all; or drop its
  // `enable_seqscan`, and each event reads the whole table.
  test("a backlog is placed in bounded transactions, in the order it was committed", async () => {
    const connection = createPgClient({ ...own, max: 1 })
    const log = new PgEventLogStorage(connection, () => {})
    await log.append({ projectId, events: [event("before")] })
    await sql`ANALYZE event_log_placements`
    for (let count = 1; count < 6; count += 1) {
      await log.append({ projectId, events: [event("before")] })
    }
    const start = await log.end({ projectId })

    const events = PLACE_BATCHES + 1
    await sql`
      INSERT INTO event_log (project_id, batch, rank, type, key, event, batch_bytes)
      SELECT ${projectId}, nextval('event_log_batches'), 1, number::text, 'Order:1', '{}', 2
      FROM generate_series(1, ${events}) AS number
    `
    await log.end({ projectId })

    await connection`SELECT pg_stat_force_next_flush()`
    const [scans] = await connection<{ rows: string }[]>`
      SELECT seq_tup_read AS rows FROM pg_stat_user_tables WHERE relname = 'event_log_placements'
    `
    const [placed] = await sql<{ transactions: number }[]>`
      SELECT count(DISTINCT xmin::text)::int AS transactions FROM event_log_placements
      WHERE position > 6
    `
    const page = await log.read({ projectId, after: start, limit: events })
    await connection.end()

    // `end` may read the table once, to find the last position.
    expect(Number(scans?.rows)).toBeLessThan(10 * events)
    expect(placed?.transactions).toBe(2)
    expect(page.events.map(({ type }) => Number(type))).toEqual(
      Array.from({ length: events }, (_, index) => index + 1)
    )
  })

  // Reproduce: run `APPENDED` as a tagged template, and the connection keeps the plan it made on an
  // almost empty log: each append reads both tables whole until the server's statistics catch up. Or
  // drop the last `enable_seqscan` of `place_event_batches`, and each look for what to number reads
  // all the placements; or find batches and keys under one OR, which reads the whole project.
  test("an append reads what it returns, on a connection that began with an empty log", async () => {
    const connection = createPgClient({ ...own, max: 1 })
    const log = new PgEventLogStorage(connection, () => {})
    await log.append({ projectId, events: [event("before")] })
    await sql`ANALYZE event_log, event_log_placements`
    for (let count = 1; count < 12; count += 1) {
      await log.append({ projectId, events: [event("before")] })
    }
    await sql`
      INSERT INTO event_log (project_id, batch, rank, type, key, event, batch_bytes)
      SELECT ${projectId}, nextval('event_log_batches'), 1, 'bulk', number::text, '{}', 2
      FROM generate_series(1, 5000) AS number
    `
    await log.end({ projectId })

    const rowsRead = async () => {
      await connection`SELECT pg_stat_force_next_flush()`
      const [scans] = await connection<{ rows: string }[]>`
        SELECT sum(seq_tup_read + CASE relname WHEN 'event_log' THEN idx_tup_fetch ELSE 0 END) AS rows
        FROM pg_stat_user_tables
        WHERE relname IN ('event_log', 'event_log_placements')
      `
      return Number(scans?.rows)
    }
    const before = await rowsRead()
    const appended = await log.append({ projectId, events: [event("after")] })
    const read = (await rowsRead()) - before
    await connection.end()

    expect(appended.map(({ type }) => type)).toEqual(["after"])
    expect(read).toBeLessThan(1_000)
  })

  // Reproduce: let `trim` or `readers.lag` skip `placeBatches`. A log that nobody reads then grows
  // for good, and nothing says that its reader is late.
  test("events nobody read yet are counted, and trimmed", async () => {
    const { readers } = own.storage.events
    const reader = { projectId, reader: "orchestrator" }
    const start = await own.storage.events.end({ projectId })
    await readers.open({ ...reader, lanes: ["sync:a"] })
    await insert(sql, "1")
    await insert(sql, "2")
    expect(await readers.lag(reader)).toMatchObject({ events: 2 })

    await insert(sql, "3")
    const limits = { maxAgeMs: 3_600_000, maxBytes: 2, maxUnreadBytes: 2 }
    expect(await own.storage.events.trim({ projectId, ...limits })).toBe(2)

    expect((await follow()).types).toEqual(["3"])
    expect(await follow(start).catch((error: unknown) => error)).toBeInstanceOf(
      StorageCursorExpiredError
    )
  })

  // Reproduce: drop `held` from `advance` and update from `unnest` directly; the updates lock the
  // lanes in the order they are given, and PostgreSQL ends one of them for a deadlock.
  test("two orchestrators move the same lanes at once, whatever their order", async () => {
    const { readers } = own.storage.events
    const reader = { projectId, reader: "orchestrator" }
    const lanes = Array.from({ length: 200 }, (_, index) => `sync:${index}`)
    await readers.open({ ...reader, lanes })

    const moves: Promise<void>[] = []
    let last = ""
    for (let round = 0; round < 20; round++) {
      await insert(sql, `${round}`)
      last = await own.storage.events.end({ projectId })

      for (const order of [lanes, [...lanes].reverse()]) {
        moves.push(
          readers.advance({ ...reader, places: new Map(order.map((lane) => [lane, last])) })
        )
      }
    }
    await Promise.all(moves)

    const places = await readers.open({ ...reader, lanes })
    expect(new Set(places.values())).toEqual(new Set([last]))
  })

  test("readers that follow many transactions receive every event once, in the log's order", async () => {
    const WRITERS = 4
    const COMMITS = 25
    const began = new Map<string, number>()
    const ended = new Map<string, number>()
    let clock = 0

    const write = async (writer: number) => {
      for (let commit = 0; commit < COMMITS; commit += 1) {
        const name = `${writer}.${commit}`
        began.set(name, ++clock)
        await own.storage.transaction(async (tx) => {
          await tx.events.append({ projectId, events: [event(`${name}.0`), event(`${name}.1`)] })
          if (commit % 3 === writer % 3) await tx.ping()
          await tx.events.append({ projectId, events: [event(`${name}.2`)] })
        })
        ended.set(name, ++clock)
      }
    }

    const start = await own.storage.events.end({ projectId })
    let writing = true
    const read = async () => {
      const received: string[] = []
      for (let cursor = start; ; ) {
        const last = !writing
        const page = await follow(cursor)
        received.push(...page.types)
        cursor = page.cursor
        if (last) return received
      }
    }
    const reading = Promise.all([read(), read(), read()])
    await Promise.all(Array.from({ length: WRITERS }, (_, writer) => write(writer)))
    writing = false

    const log = (await follow(start)).types
    expect(await reading).toEqual([log, log, log])
    expect(new Set(log).size).toBe(WRITERS * COMMITS * 3)

    // A transaction's events follow one another, and come after those of every transaction that had
    // committed when it began.
    const commits = log.flatMap((type, index) => (index % 3 === 0 ? [type.slice(0, -2)] : []))
    expect(log).toEqual(commits.flatMap((name) => [`${name}.0`, `${name}.1`, `${name}.2`]))
    const misplaced = commits.flatMap((name, index) =>
      commits.slice(index + 1).filter((later) => ended.get(later)! < began.get(name)!)
    )
    expect(misplaced).toEqual([])
  })

  test("an event another transaction is writing under the same key is waited for", async () => {
    const committing = await openTransaction(own.storage, event("first", "once"))
    const repeat = append(event("repeat", "once"))
    await waitForLockWait(own.connectionString, repeat)
    await committing.commit()
    expect((await repeat).map(({ type }) => type)).toEqual(["first"])

    const rollingBack = await openTransaction(own.storage, event("lost", "other"))
    const kept = append(event("kept", "other"))
    await waitForLockWait(own.connectionString, kept)
    await rollingBack.rollBack()
    expect((await kept).map(({ type }) => type)).toEqual(["kept"])

    expect((await follow()).types).toEqual(["first", "kept"])
  })

  // The server's statistics are those of a log with one event, as after a burst. Reproduce: join the
  // events to their positions and sort them, without `batches`, or put the project first in
  // `event_log_key`. Each page then reads everything the log holds after it, or all of it.
  test("a page reads about what it returns, however far the log goes on", async () => {
    await append(event("before"))
    await sql`ANALYZE event_log, event_log_placements`
    await sql`
      INSERT INTO event_log (project_id, batch, rank, type, key, event, batch_bytes)
      SELECT ${projectId}, -((number - 1) / 1000) - 1, (number - 1) % 1000 + 1,
        'bulk', number::text, '{}', CASE WHEN number % 1000 = 0 THEN 2000 END
      FROM generate_series(1, 40000) AS number
      ORDER BY number
    `
    await own.storage.events.end({ projectId })

    const tuplesRead = (after?: EventCursor) =>
      sql.begin(async (tx) => {
        const page = await new PgEventLogStorage(tx, () => {}).read({
          projectId,
          limit: 100,
          ...(after === undefined ? {} : { after }),
        })
        const [row] = await tx<{ tuples: string }[]>`
          SELECT sum(coalesce(idx_tup_fetch, 0) + seq_tup_read) AS tuples
          FROM pg_stat_xact_user_tables WHERE relname LIKE 'event_log%'
        `
        return { page, tuples: Number(row?.tuples) }
      })

    const first = await tuplesRead()
    const second = await tuplesRead(first.page.cursor)

    for (const { page, tuples } of [first, second]) {
      expect(page.events).toHaveLength(100)
      expect(page.hasMore).toBe(true)
      expect(tuples).toBeLessThan(1_000)
    }
  })
})
