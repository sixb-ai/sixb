import { randomUUID } from "node:crypto"
import { getInvalidJsonValueReason } from "@sixb/core"
import {
  type Broker,
  BrokerCursorExpiredError,
  BrokerError,
  type BrokerPage,
  type BrokerRecord,
  type BrokerRecordInput,
  type BrokerRetention,
  type BrokerStreamDefinition,
  type BrokerSubscribeOptions,
} from "@sixb/core/broker"
import { startStorageSubscription } from "@sixb/core/internal/storage"
import { type Storage, StorageCursorExpiredError } from "@sixb/core/storage"
import type { PostgresStorage } from "../index"
import type { PgNotifications } from "../notifications"
import type { SQL } from "../pg-client"
import { sharedConnectionsOf } from "../shared-connections"
import { isStorageUnavailable } from "../storage-errors"
import { FollowedStreams, streamTopic } from "./followed-streams"
import {
  type BrokerRecordRow,
  MAX_STREAM_NAME,
  readStream,
  type StreamName,
  type StreamPage,
  type StreamRange,
  toRecord,
} from "./reads"

/** Records one read looks at, however few of them match its filters. */
const READ_RECORDS = 1_000

/** Streams a process remembers the retention of, beside those it follows. */
const REMEMBERED_STREAMS = 10_000

/** How often a process that appends looks for idle streams, and how many a statement deletes. */
const TRIM_INTERVAL_MS = 10 * 60_000
const TRIM_STREAMS = 100

/** How long appends wait for a database that went away, as in a restart, and between two tries. */
const AWAY_MS = 5_000
const AWAY_RETRY_MS = 50

interface RecordFilter {
  readonly names?: readonly string[]
  readonly keys?: readonly string[]
}

/**
 * A broker in the project's PostgreSQL, on the connections its storage already has. See README.md,
 * "Broker".
 *
 * ```ts
 * const storage = new PostgresStorage({ connectionString: process.env.DATABASE_URL! })
 *
 * export const sixb = await createSixb({ storage, broker: new PostgresBroker(storage) })
 * ```
 */
export class PostgresBroker implements Broker {
  readonly scope = "shared" as const

  private readonly sql: SQL
  private readonly notifications: PgNotifications
  private readonly followed: FollowedStreams
  /** What each stream was ensured with here. Its next append writes it: nothing is stored sooner. */
  private readonly ensured = new Map<string, BrokerRetention>()
  private readonly subscriptions = new Set<() => void>()
  private trimAt = 0
  /** The database's current outage: when the first append to fail began, and the last one failed. */
  private away: { since: number; until: number } | undefined
  private closed = false

  constructor(storage: PostgresStorage) {
    const { sql, notifications } = sharedConnectionsOf(storage)
    this.sql = sql
    this.notifications = notifications
    this.followed = new FollowedStreams(sql, notifications)
  }

  async ensureStream(params: { projectId: string; stream: BrokerStreamDefinition }): Promise<void> {
    const { id: streamId, retention = {} } = params.stream
    this.remember(streamTopic(this.checked({ projectId: params.projectId, streamId })), retention)
  }

  async append(
    params: StreamName & { records: readonly BrokerRecordInput[] }
  ): Promise<readonly BrokerRecord[]> {
    const { projectId, streamId, topic, retention } = this.requireEnsured(params)
    const { records } = params
    if (records.length === 0) return []
    for (const { payload } of records) {
      const reason = getInvalidJsonValueReason(payload, "record.payload")
      if (reason) throw new BrokerError(`record.payload must be a JSON value; ${reason}`)
    }

    const names = records.map(({ name }) => name ?? null)
    const keys = records.map(({ key }) => key ?? null)
    const payloads = records.map(({ payload }) => JSON.stringify(payload))
    // Every record has one: an append whose answer was lost with its connection is sent again.
    const idempotencyKeys = records.map(({ idempotencyKey }) => idempotencyKey ?? randomUUID())

    const rows = await this.whenReachable(
      () => this.sql<BrokerRecordRow[]>`
        SELECT * FROM append_broker_records(
          ${projectId}, ${streamId},
          ${retention.maxAgeMs ?? null}, ${retention.maxRecords ?? null},
          ${retention.maxBytes ?? null},
          ${names}::text[], ${keys}::text[], ${payloads}::text[], ${idempotencyKeys}::text[]
        )
      `
    )
    this.notifications.announce(topic)
    if (Date.now() >= this.trimAt) void this.trim()
    return rows.map((row) => toRecord(streamId, row))
  }

  async read(
    params: StreamName & RecordFilter & { afterCursor?: string; limit?: number }
  ): Promise<BrokerPage> {
    const { afterCursor: after } = params
    const { records, cursor, hasMore } = await this.scan(params, after, (after, limit) => ({
      after,
      limit,
    }))
    return { records, cursor, hasMore }
  }

  async tail(
    params: StreamName & RecordFilter & { beforeCursor?: string; limit?: number }
  ): Promise<BrokerPage> {
    const { beforeCursor } = params
    const { records, cursor, hasMore } = await this.scan(params, beforeCursor, (before, limit) => ({
      before,
      limit,
    }))
    return { records: records.reverse(), cursor, hasMore }
  }

  async latestCursor(params: StreamName): Promise<string | undefined> {
    const { end, floor } = await readStream(this.sql, this.checked(params), { limit: 0 })
    return end === floor ? undefined : end
  }

  async subscribe(
    params: StreamName & RecordFilter & { from?: "latest" | "earliest"; afterCursor?: string },
    handler: (records: readonly BrokerRecord[]) => unknown,
    options: BrokerSubscribeOptions = {}
  ): Promise<() => void> {
    const name = this.requireEnsured(params)
    const { afterCursor, from } = params
    const page = await this.readPage(name, { after: afterCursor, limit: 0 })
    this.assertOpen()

    const matches = matching(params)
    const { onTrimmed } = options
    const stop = startStorageSubscription({
      follower: this.followed.follow(name),
      first: { ...page, cursor: afterCursor ?? (from === "earliest" ? page.floor : page.end) },
      deliver: (page) => {
        const records = page.records.filter(matches)
        return records.length > 0 ? handler(records) : undefined
      },
      onTrimmed: (lastTrimmedCursor) => onTrimmed?.({ lastTrimmedCursor }),
    })
    this.subscriptions.add(stop)

    return () => {
      this.subscriptions.delete(stop)
      stop()
    }
  }

  /** This broker on another PostgreSQL storage, such as a branch's; refused on any other storage. */
  withStorage(storage: Storage): PostgresBroker {
    return new PostgresBroker(storage as PostgresStorage)
  }

  /** Stops its subscriptions. The connections are the storage's to close. */
  close(): void {
    this.closed = true
    for (const stop of this.subscriptions) stop()
    this.subscriptions.clear()
  }

  /**
   * Runs an append again while the database is away: live text has no other copy to be read from.
   * All appends share one wait, so a long outage holds up a reply once, and not at every record.
   * One that begins well after the last failure is met by another outage, with a wait of its own.
   */
  private async whenReachable<T>(append: () => PromiseLike<T>): Promise<T> {
    for (;;) {
      const began = Date.now()
      try {
        const result = await append()
        this.away = undefined
        return result
      } catch (error) {
        if (this.closed || !isStorageUnavailable(error)) throw error
        const known = this.away && began - this.away.until < AWAY_MS ? this.away : undefined
        this.away = { since: known?.since ?? began, until: Date.now() }
        if (this.away.until - this.away.since >= AWAY_MS) throw error
      }
      await new Promise((resolve) => setTimeout(resolve, AWAY_RETRY_MS))
    }
  }

  /**
   * Deletes the streams whose every record left retention. Appends start it, and none waits for it:
   * streams only pile up where something is appended.
   */
  private async trim(): Promise<void> {
    this.trimAt = Date.now() + TRIM_INTERVAL_MS
    try {
      for (let deleted = TRIM_STREAMS; deleted === TRIM_STREAMS && !this.closed; ) {
        const { count } = await this.sql`
          WITH idle AS MATERIALIZED (
            SELECT project_id, stream_id, id FROM broker_streams
            WHERE appended_at < clock_timestamp() - max_age_ms * interval '1 millisecond'
            LIMIT ${TRIM_STREAMS}
            FOR UPDATE SKIP LOCKED
          ), emptied AS (
            DELETE FROM broker_records USING idle WHERE stream = idle.id
          )
          DELETE FROM broker_streams AS held USING idle
          WHERE held.project_id = idle.project_id AND held.stream_id = idle.stream_id
        `
        deleted = count
      }
    } catch (error) {
      if (this.closed) return
      console.warn(
        "[SixbPg] Could not delete idle broker streams; a later append tries again.",
        error
      )
    }
  }

  /** Reads on until `limit` records match, and one more says there are others. */
  private async scan(
    params: StreamName & RecordFilter & { limit?: number },
    start: string | undefined,
    range: (cursor: string | undefined, limit: number) => StreamRange
  ): Promise<{ records: BrokerRecord[]; cursor: string | undefined; hasMore: boolean }> {
    const name = this.checked(params)
    const { limit = Number.POSITIVE_INFINITY, names, keys } = params
    const records: BrokerRecord[] = []
    if (limit <= 0) return { records, cursor: start, hasMore: false }

    const matches = matching(params)
    // A filter may leave out most of what is read, so `limit` says nothing of how much to read.
    const filtered = Boolean(names?.length || keys?.length)
    const pageSize = filtered ? READ_RECORDS : Math.min(READ_RECORDS, limit + 1)
    for (let cursor = start; ; ) {
      const page = await this.readPage(name, range(cursor, pageSize))
      for (const record of page.records) {
        if (!matches(record)) continue
        if (records.length === limit)
          return { records, cursor: records.at(-1)!.cursor, hasMore: true }
        records.push(record)
      }
      // Nothing was looked at: the reader stays where it is.
      if (page.records.length > 0) cursor = page.cursor
      if (!page.hasMore) return { records, cursor, hasMore: false }
    }
  }

  private async readPage(name: StreamName, range: StreamRange): Promise<StreamPage> {
    try {
      return await readStream(this.sql, name, range)
    } catch (error) {
      if (!(error instanceof StorageCursorExpiredError)) throw error
      throw new BrokerCursorExpiredError(
        `Cursor '${error.cursor}' is older than what stream '${name.streamId}' retains.`
      )
    }
  }

  private requireEnsured(name: StreamName) {
    const { projectId, streamId } = this.checked(name)
    const topic = streamTopic({ projectId, streamId })
    const retention = this.ensured.get(topic)
    if (!retention) {
      throw new BrokerError(
        `Stream '${streamId}' has not been ensured for project '${projectId}'. Call ensureStream() first.`
      )
    }
    this.remember(topic, retention)
    return { projectId, streamId, topic, retention }
  }

  /** Forgets the stream least recently used: nobody ensures one again while they follow it. */
  private remember(topic: string, retention: BrokerRetention): void {
    this.ensured.delete(topic)
    this.ensured.set(topic, retention)
    if (this.ensured.size <= REMEMBERED_STREAMS) return

    for (const oldest of this.ensured.keys()) {
      if (this.followed.has(oldest)) continue
      this.ensured.delete(oldest)
      return
    }
  }

  private checked({ projectId, streamId }: StreamName): StreamName {
    this.assertOpen()
    for (const [value, label] of [
      [projectId, "projectId"],
      [streamId, "Stream id"],
    ] as const) {
      if (!value.trim()) throw new BrokerError(`${label} must not be empty`)
      if (Buffer.byteLength(value) > MAX_STREAM_NAME) {
        throw new BrokerError(`${label} must be at most ${MAX_STREAM_NAME} bytes`)
      }
    }
    return { projectId, streamId }
  }

  private assertOpen(): void {
    if (this.closed) throw new BrokerError("The broker has been closed")
  }
}

function matching(filter: RecordFilter): (record: BrokerRecord) => boolean {
  const names = filter.names?.length ? new Set(filter.names) : undefined
  const keys = filter.keys?.length ? new Set(filter.keys) : undefined
  return ({ name, key }) =>
    (!names || (name !== undefined && names.has(name))) &&
    (!keys || (key !== undefined && keys.has(key)))
}
