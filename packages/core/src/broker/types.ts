import type { JsonValue } from "../json"
import type { ProviderScope } from "../provider-scope"
import type { Storage } from "../storage/types"

/**
 * Opaque broker cursor.
 *
 * Cursors are provider-owned tokens. Core must not parse, increment, compare,
 * or assume ordering from the cursor format.
 */
export type BrokerCursor = string

export interface BrokerRetention {
  readonly maxAgeMs?: number
  readonly maxRecords?: number
  /** Provider-accounted retained bytes. Oldest records are discarded first. */
  readonly maxBytes?: number
}

export interface BrokerStreamDefinition {
  readonly id: string
  readonly retention?: BrokerRetention
}

/** Per-stream overrides at creation; omitted limits keep the stream's own defaults. */
export type BrokerStreamRetention = Readonly<Record<string, BrokerRetention>>

export interface BrokerRecordInput {
  readonly name?: string
  readonly key?: string
  readonly payload: JsonValue
  /**
   * Makes retries and racing publishers safe. A record whose key a stream saw within the provider's
   * window, two minutes by default, is not stored again: the append returns the first one.
   */
  readonly idempotencyKey?: string
}

export interface BrokerRecord {
  readonly streamId: string
  readonly cursor: BrokerCursor
  readonly name?: string
  readonly key?: string
  readonly payload: JsonValue
  readonly publishedAt: string
}

/** Retention passed a subscription's position before it delivered the records after it. */
export interface BrokerTrim {
  /** The newest record retention discarded. Records after it are still delivered. */
  readonly lastTrimmedCursor: BrokerCursor
}

export interface BrokerSubscribeOptions {
  /**
   * Called when retention passes the subscription's position: a `read` after that position would
   * be rejected as expired. Delivery then continues with the oldest retained record, so the
   * subscriber has missed records and should recover from current state. A provider may only
   * check for this when the option is given.
   */
  readonly onTrimmed?: (trim: BrokerTrim) => void
}

/** One directional broker page plus the opaque cursor to continue from. */
export interface BrokerPage {
  readonly records: readonly BrokerRecord[]
  /** Last record scanned in the requested direction, even when no record matched. */
  readonly cursor?: BrokerCursor
  /** Whether the provider may have more records to scan in the requested direction. */
  readonly hasMore: boolean
}

export interface Broker {
  /**
   * Ensures a retained stream exists for the given project, with the stream's retention: an
   * existing stream takes the retention it is ensured with, so a limit added later applies to it.
   * A lowered limit takes effect by the next append.
   */
  ensureStream(params: { projectId: string; stream: BrokerStreamDefinition }): Promise<void>

  /** Appends records to an ensured stream. */
  append(params: {
    projectId: string
    streamId: string
    records: readonly BrokerRecordInput[]
  }): Promise<readonly BrokerRecord[]>

  /**
   * Reads retained records after an exclusive cursor. `limit` applies after
   * filtering by `names` and `keys`. The returned cursor advances over scanned
   * non-matches, so repeated filtered reads always make progress.
   *
   * Providers must reject `afterCursor` values that are older than the retained
   * range instead of silently advancing to the first retained record.
   */
  read(params: {
    projectId: string
    streamId: string
    afterCursor?: BrokerCursor
    limit?: number
    names?: readonly string[]
    keys?: readonly string[]
  }): Promise<BrokerPage>

  /**
   * Reads the most recent retained records before an exclusive cursor. Records
   * are returned oldest-first; `cursor` points at the oldest record scanned and
   * can be passed back as `beforeCursor` to continue toward older history.
   */
  tail(params: {
    projectId: string
    streamId: string
    beforeCursor?: BrokerCursor
    limit?: number
    names?: readonly string[]
    keys?: readonly string[]
  }): Promise<BrokerPage>

  /**
   * Returns the latest retained cursor without reading the stream contents.
   * Returns undefined when the stream is missing or has no retained records.
   */
  latestCursor(params: { projectId: string; streamId: string }): Promise<BrokerCursor | undefined>

  /**
   * Subscribes to retained/live records. Defaults to `from: "latest"` unless
   * `afterCursor` is provided.
   *
   * Like `read`, providers must reject an `afterCursor` older than the retained
   * range rather than silently advancing to the first retained record, so a
   * resuming subscriber learns the gap exists instead of mistaking a truncated
   * stream for a complete one.
   *
   * A returned handler promise is awaited before the next delivery. Providers
   * bound read-ahead instead of accumulating pending handler calls. Return the
   * processing promise to apply backpressure; detached work cannot be bounded.
   * Handler errors remain isolated from publishers and other subscribers; they
   * are not a negative acknowledgement. Reliable consumers must retry within
   * their handler before returning. No progress survives a process restart.
   *
   * Unsubscribe stops further delivery, not an already running callback. Its
   * owner must cancel/drain that work; provider close must not wait indefinitely
   * for an uncooperative handler. Return values other than promises are ignored.
   *
   * A subscriber that falls behind retention is told through `options.onTrimmed`.
   */
  subscribe(
    params: {
      projectId: string
      streamId: string
      from?: "latest" | "earliest"
      afterCursor?: BrokerCursor
      names?: readonly string[]
      keys?: readonly string[]
    },
    handler: (records: readonly BrokerRecord[]) => unknown,
    options?: BrokerSubscribeOptions
  ): Promise<() => void>

  /**
   * Whether this broker can be shared across processes.
   *
   * With a `"process"` broker each role has its own private streams. Its live text then crosses no
   * process boundary: a worker role publishes none, and the app reads a run from storage.
   */
  readonly scope: ProviderScope

  /**
   * The same broker kept in another storage, for one that lives in the project's own, such as
   * `PostgresBroker`: on a branch, that storage is opened on the runtime's copy, and its broker goes
   * with it. A broker of its own omits it: a branch's streams are then named apart on it.
   */
  withStorage?(storage: Storage): Broker

  /**
   * Release external resources. Optional: a provider that owns none omits it.
   *
   * Widened from `Promise<void>` so every provider slot declares the same shape —
   * `SqliteStorage.close()` is synchronous, and callers `await` either way.
   */
  close?(): void | Promise<void>
}
