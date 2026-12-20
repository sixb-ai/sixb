import { getInvalidJsonValueReason, type JsonValue } from "../json"
import { BrokerCursorExpiredError, BrokerError } from "./errors"
import { createStreamRetentionResolver } from "./retention"
import { waitForSubscriber } from "./subscriber"
import type {
  Broker,
  BrokerPage,
  BrokerRecord,
  BrokerRecordInput,
  BrokerStreamDefinition,
  BrokerStreamRetention,
  BrokerSubscribeOptions,
} from "./types"

/** As long as Redis and NATS remember a key by default, while the stream holds its record. */
const DEDUPE_WINDOW_MS = 120_000

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024

/** What a record takes besides its JSON: its object, its place in the stream, its key. */
const RECORD_OVERHEAD_BYTES = 256

/** How often records past their age, and streams left empty, are dropped. */
const SWEEP_MS = 30_000

/** How long an empty stream nobody follows waits for the append that its `ensureStream` is for. */
const EMPTY_STREAM_MS = 60_000

/** The most a subscriber is handed at once, past the first record: what a slow one holds on to. */
const DELIVERY_MAX_BYTES = 1024 * 1024

// Payloads are validated by assertBrokerPayload above the call site, so we can
// skip the redundant validity walk that cloneJsonValue performs.
function cloneValidatedPayload(value: JsonValue): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue
}

// Records stored internally carry a numeric publishedAtMs alongside the public
// ISO publishedAt string so retention sweeps can avoid Date.parse on every
// record on every append/read.
interface StoredRecord extends BrokerRecord {
  readonly publishedAtMs: number
  readonly byteSize: number
  readonly idempotencyKey?: string
}

interface StoredStream {
  definition: BrokerStreamDefinition
  nextSequence: bigint
  records: StoredRecord[]
  retainedBytes: number
  /** The retained record each recent idempotency key stored, oldest first. */
  readonly deduped: Map<string, StoredRecord>
  usedAtMs: number
}

interface Subscription {
  readonly projectId: string
  readonly streamId: string
  readonly names?: readonly string[]
  readonly keys?: readonly string[]
  readonly handler: (records: readonly BrokerRecord[]) => unknown
  readonly onTrimmed?: BrokerSubscribeOptions["onTrimmed"]
  cursor: string
  pumping: boolean
  readonly controller: AbortController
}

export interface InMemoryBrokerOptions {
  readonly streamRetention?: BrokerStreamRetention
  /**
   * The most every stream together keeps, 64 MiB by default. The streams written longest ago go
   * first, whatever their own retention.
   */
  readonly maxBytes?: number
}

/**
 * A broker for one process, in its memory: what it carries ends with the process. Records go at
 * their age, a stream nobody follows goes once it is empty, and `maxBytes` bounds the whole.
 */
export class InMemoryBroker implements Broker {
  readonly scope = "process" as const
  /** The stream written longest ago comes first. */
  private readonly streams = new Map<string, StoredStream>()
  private readonly maxBytes: number
  private retainedBytes = 0
  /**
   * Where the next stream starts. Past every cursor given before, by this process or by an earlier
   * one, so that a cursor of a stream that is gone has expired instead of naming another record.
   */
  private firstSequence = BigInt(Date.now()) * 1_000n
  private sweepTimer: ReturnType<typeof setTimeout> | undefined
  private readonly subscriptions = new Set<Subscription>()
  private readonly resolveStream: ReturnType<typeof createStreamRetentionResolver>

  constructor(options: InMemoryBrokerOptions = {}) {
    this.resolveStream = createStreamRetentionResolver(options.streamRetention)
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    if (!Number.isSafeInteger(this.maxBytes) || this.maxBytes <= 0) {
      throw new BrokerError("maxBytes must be a positive integer")
    }
  }

  async ensureStream(params: { projectId: string; stream: BrokerStreamDefinition }): Promise<void> {
    assertProjectId(params.projectId)
    assertStream(params.stream)
    this.getOrCreateStream(params.projectId, this.resolveStream(params.stream))
  }

  async append(params: {
    projectId: string
    streamId: string
    records: readonly BrokerRecordInput[]
  }): Promise<readonly BrokerRecord[]> {
    assertProjectId(params.projectId)
    assertStreamId(params.streamId)

    if (params.records.length === 0) {
      return []
    }

    for (const record of params.records) {
      assertBrokerPayload(record.payload)
    }

    const storedStream = this.getEnsuredStream(params.projectId, params.streamId)
    forgetExpiredKeys(storedStream)

    const stored: StoredRecord[] = []
    const appended: StoredRecord[] = []

    for (const record of params.records) {
      const duplicate = storedStream.deduped.get(record.idempotencyKey ?? "")
      if (duplicate) {
        appended.push(duplicate)
        continue
      }

      const cursor = storedStream.nextSequence.toString()
      storedStream.nextSequence += 1n
      const publishedAtMs = Date.now()
      const storedRecord = {
        streamId: params.streamId,
        cursor,
        name: record.name,
        key: record.key,
        payload: cloneValidatedPayload(record.payload as JsonValue),
        publishedAt: new Date(publishedAtMs).toISOString(),
        publishedAtMs,
        idempotencyKey: record.idempotencyKey,
      }
      const sized = { ...storedRecord, byteSize: utf8Bytes(JSON.stringify(storedRecord)) }

      stored.push(sized)
      appended.push(sized)
      if (record.idempotencyKey !== undefined) {
        storedStream.deduped.set(record.idempotencyKey, sized)
      }
    }

    storedStream.records.push(...stored)
    for (const record of stored) {
      storedStream.retainedBytes += record.byteSize
      this.retainedBytes += record.byteSize + RECORD_OVERHEAD_BYTES
    }
    this.moveToLatest(params.projectId, storedStream)
    this.applyRetention(storedStream)
    this.applyMaxBytes()
    const records = appended.map(toBrokerRecord)
    if (stored.length > 0) this.notify(params.projectId, params.streamId)
    return records
  }

  async read(params: {
    projectId: string
    streamId: string
    afterCursor?: string
    limit?: number
    names?: readonly string[]
    keys?: readonly string[]
  }): Promise<BrokerPage> {
    assertProjectId(params.projectId)
    assertStreamId(params.streamId)
    assertCursor(params.afterCursor)

    if (params.limit !== undefined && params.limit <= 0) {
      return { records: [], cursor: params.afterCursor, hasMore: false }
    }

    const storedStream = this.streams.get(streamKey(params.projectId, params.streamId))
    if (!storedStream) {
      return { records: [], cursor: params.afterCursor, hasMore: false }
    }

    this.applyRetention(storedStream)
    this.assertCursorInRetainedRange(storedStream, params.afterCursor)
    return this.readForward(storedStream.records, {
      afterCursor: params.afterCursor,
      limit: params.limit,
      names: params.names,
      keys: params.keys,
    })
  }

  async tail(params: {
    projectId: string
    streamId: string
    beforeCursor?: string
    limit?: number
    names?: readonly string[]
    keys?: readonly string[]
  }): Promise<BrokerPage> {
    assertProjectId(params.projectId)
    assertStreamId(params.streamId)
    assertCursor(params.beforeCursor)

    if (params.limit !== undefined && params.limit <= 0) {
      return { records: [], cursor: params.beforeCursor, hasMore: false }
    }

    const storedStream = this.streams.get(streamKey(params.projectId, params.streamId))
    if (!storedStream) {
      return { records: [], cursor: params.beforeCursor, hasMore: false }
    }

    this.applyRetention(storedStream)
    this.assertTailCursorInRetainedRange(storedStream, params.beforeCursor)
    return this.readBackward(storedStream.records, params)
  }

  async latestCursor(params: { projectId: string; streamId: string }): Promise<string | undefined> {
    assertProjectId(params.projectId)
    assertStreamId(params.streamId)

    const storedStream = this.streams.get(streamKey(params.projectId, params.streamId))
    if (!storedStream) {
      return undefined
    }

    this.applyRetention(storedStream)
    return storedStream.records.at(-1)?.cursor
  }

  async subscribe(
    params: {
      projectId: string
      streamId: string
      from?: "latest" | "earliest"
      afterCursor?: string
      names?: readonly string[]
      keys?: readonly string[]
    },
    handler: (records: readonly BrokerRecord[]) => unknown,
    options: BrokerSubscribeOptions = {}
  ): Promise<() => void> {
    assertProjectId(params.projectId)
    assertStreamId(params.streamId)
    assertCursor(params.afterCursor)
    const storedStream = this.getEnsuredStream(params.projectId, params.streamId)

    // Retention may have trimmed past the caller's cursor. Reject that here rather than let
    // `readForward` skip silently to the oldest retained record: a resuming subscriber would be
    // fast-forwarded over the gap and would believe it had seen everything. `read` and `tail`
    // already reject it, and so does the Redis provider, so this keeps the three consistent.
    // Checked before the subscription is registered so a throw cannot leave one behind.
    this.applyRetention(storedStream)
    this.assertCursorInRetainedRange(storedStream, params.afterCursor)

    const startMode = params.afterCursor !== undefined ? undefined : (params.from ?? "latest")
    const subscription: Subscription = {
      projectId: params.projectId,
      streamId: params.streamId,
      names: params.names,
      keys: params.keys,
      handler,
      onTrimmed: options.onTrimmed,
      cursor:
        params.afterCursor ??
        (startMode === "earliest"
          ? BigInt(storedStream.records[0]?.cursor ?? storedStream.nextSequence) - 1n
          : storedStream.nextSequence - 1n
        ).toString(),
      pumping: false,
      controller: new AbortController(),
    }
    this.subscriptions.add(subscription)

    if (params.afterCursor !== undefined || startMode === "earliest") {
      this.deliver(subscription)
    }

    return () => {
      this.subscriptions.delete(subscription)
      subscription.controller.abort()
      storedStream.usedAtMs = Date.now()
    }
  }

  private getOrCreateStream(projectId: string, stream: BrokerStreamDefinition): StoredStream {
    const key = streamKey(projectId, stream.id)
    let storedStream = this.streams.get(key)
    if (!storedStream) {
      storedStream = {
        definition: stream,
        nextSequence: this.firstSequence,
        records: [],
        retainedBytes: 0,
        deduped: new Map(),
        usedAtMs: Date.now(),
      }
      this.streams.set(key, storedStream)
      this.scheduleSweep()
    } else {
      // An existing stream takes the retention it is ensured with.
      storedStream.definition = stream
      storedStream.usedAtMs = Date.now()
    }
    this.applyRetention(storedStream)
    return storedStream
  }

  private getEnsuredStream(projectId: string, streamId: string): StoredStream {
    const storedStream = this.streams.get(streamKey(projectId, streamId))
    if (!storedStream) {
      throw new BrokerError(
        `stream '${streamId}' has not been ensured for project '${projectId}'. Call ensureStream() before append or subscribe.`
      )
    }
    return storedStream
  }

  private applyRetention(storedStream: StoredStream): void {
    const { retention } = storedStream.definition
    if (!retention) {
      return
    }

    let removeCount = 0
    const records = storedStream.records

    if (retention.maxAgeMs !== undefined) {
      if (retention.maxAgeMs <= 0) {
        removeCount = records.length
      } else {
        const oldestAllowed = Date.now() - retention.maxAgeMs
        // Records are appended in chronological order, so we only need to find
        // the first record that is still in range and slice off the prefix —
        // avoids walking the entire retained set on every sweep.
        let firstInRange = 0
        while (
          firstInRange < records.length &&
          records[firstInRange].publishedAtMs < oldestAllowed
        ) {
          firstInRange += 1
        }
        removeCount = Math.max(removeCount, firstInRange)
      }
    }

    if (retention.maxRecords !== undefined) {
      if (retention.maxRecords <= 0) {
        removeCount = records.length
      } else if (records.length - removeCount > retention.maxRecords) {
        removeCount = records.length - retention.maxRecords
      }
    }

    if (retention.maxBytes !== undefined) {
      if (retention.maxBytes <= 0) {
        removeCount = records.length
      } else {
        let bytes = storedStream.retainedBytes
        for (let index = 0; index < removeCount; index += 1) {
          bytes -= records[index]!.byteSize
        }
        while (removeCount < records.length && bytes > retention.maxBytes) {
          bytes -= records[removeCount]!.byteSize
          removeCount += 1
        }
      }
    }

    this.drop(storedStream, removeCount)
  }

  /** Forgets a stream's oldest records, and the keys that would give them back. */
  private drop(storedStream: StoredStream, count: number): void {
    if (count === 0) return

    for (const record of storedStream.records.slice(0, count)) {
      storedStream.retainedBytes -= record.byteSize
      this.retainedBytes -= record.byteSize + RECORD_OVERHEAD_BYTES

      const { idempotencyKey } = record
      if (idempotencyKey !== undefined && storedStream.deduped.get(idempotencyKey) === record) {
        storedStream.deduped.delete(idempotencyKey)
      }
    }
    storedStream.records = storedStream.records.slice(count)
  }

  private moveToLatest(projectId: string, storedStream: StoredStream): void {
    const key = streamKey(projectId, storedStream.definition.id)
    storedStream.usedAtMs = Date.now()
    this.streams.delete(key)
    this.streams.set(key, storedStream)
  }

  /** Empties the streams written longest ago; the one being written loses its oldest records. */
  private applyMaxBytes(): void {
    if (this.retainedBytes <= this.maxBytes) return

    let left = this.streams.size
    for (const stream of this.streams.values()) {
      left -= 1
      if (left > 0) {
        this.drop(stream, stream.records.length)
      } else {
        this.drop(stream, this.countPastMaxBytes(stream))
      }
      if (this.retainedBytes <= this.maxBytes) return
    }
  }

  private countPastMaxBytes({ records }: StoredStream): number {
    let count = 0
    for (let excess = this.retainedBytes - this.maxBytes; excess > 0; count += 1) {
      excess -= records[count]!.byteSize + RECORD_OVERHEAD_BYTES
    }
    return count
  }

  private scheduleSweep(): void {
    if (this.sweepTimer || this.streams.size === 0) return

    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = undefined
      this.sweep()
      this.scheduleSweep()
    }, SWEEP_MS)
    this.sweepTimer.unref?.()
  }

  private sweep(): void {
    const unused = Date.now() - EMPTY_STREAM_MS
    const followed = new Set(
      [...this.subscriptions].map(({ projectId, streamId }) => streamKey(projectId, streamId))
    )

    for (const [key, stream] of this.streams) {
      this.applyRetention(stream)
      if (stream.records.length > 0 || stream.usedAtMs > unused || followed.has(key)) continue

      this.streams.delete(key)
      if (stream.nextSequence > this.firstSequence) this.firstSequence = stream.nextSequence
    }
  }

  private assertCursorInRetainedRange(
    storedStream: StoredStream,
    afterCursor: string | undefined
  ): void {
    if (afterCursor === undefined) {
      return
    }

    const requestedNextSequence = BigInt(afterCursor) + 1n
    const firstRecord = storedStream.records[0]
    const firstAvailableSequence =
      firstRecord === undefined ? storedStream.nextSequence : BigInt(firstRecord.cursor)

    if (requestedNextSequence < firstAvailableSequence) {
      throw new BrokerCursorExpiredError(
        `afterCursor '${afterCursor}' is outside the retained range for stream '${storedStream.definition.id}'. ` +
          `The next requested cursor sequence is '${requestedNextSequence}', but the earliest ` +
          `available cursor sequence is '${firstAvailableSequence}'.`
      )
    }
    // A process that started later gave it, such as another one that serves the same page.
    if (requestedNextSequence > storedStream.nextSequence) {
      throw new BrokerCursorExpiredError(
        `afterCursor '${afterCursor}' is past the end of stream '${storedStream.definition.id}'.`
      )
    }
  }

  private assertTailCursorInRetainedRange(
    storedStream: StoredStream,
    beforeCursor: string | undefined
  ): void {
    if (beforeCursor === undefined || storedStream.records.length === 0) {
      return
    }
    const firstAvailableSequence = BigInt(storedStream.records[0]!.cursor)
    if (BigInt(beforeCursor) < firstAvailableSequence) {
      throw new BrokerCursorExpiredError(
        `beforeCursor '${beforeCursor}' is outside the retained range for stream '${storedStream.definition.id}'. ` +
          `The earliest available cursor sequence is '${firstAvailableSequence}'.`
      )
    }
  }

  private notify(projectId: string, streamId: string): void {
    for (const subscription of this.subscriptions) {
      if (subscription.projectId !== projectId || subscription.streamId !== streamId) {
        continue
      }
      this.deliver(subscription)
    }
  }

  private deliver(subscription: Subscription): void {
    if (subscription.pumping) return
    subscription.pumping = true
    // Only the retained stream holds the backlog, never a second queue of cloned batches.
    void this.pump(subscription).catch((error) => {
      this.subscriptions.delete(subscription)
      subscription.controller.abort()
      console.error("[InMemoryBroker] Subscription stopped:", error)
    })
  }

  private async pump(subscription: Subscription): Promise<void> {
    while (this.subscriptions.has(subscription)) {
      const stream = this.getEnsuredStream(subscription.projectId, subscription.streamId)
      this.applyRetention(stream)
      this.skipTrimmed(stream, subscription)
      const page = this.readForward(stream.records, {
        afterCursor: subscription.cursor,
        names: subscription.names,
        keys: subscription.keys,
        limit: 100,
        maxBytes: DELIVERY_MAX_BYTES,
      })
      if (page.records.length === 0) {
        subscription.cursor = page.cursor ?? subscription.cursor
        // Clear synchronously: an append must not miss the wake-up between return and finally.
        subscription.pumping = false
        return
      }
      try {
        await waitForSubscriber(subscription.handler(page.records), subscription.controller.signal)
      } catch {
        // Preserve observer error isolation, including rejected async callbacks.
      }
      if (!this.subscriptions.has(subscription)) return
      subscription.cursor = page.cursor ?? subscription.cursor
    }
  }

  /** Moves a subscription retention passed to the oldest retained record, and tells it. */
  private skipTrimmed(stream: StoredStream, subscription: Subscription): void {
    const firstRecord = stream.records[0]
    const firstSequence =
      firstRecord === undefined ? stream.nextSequence : BigInt(firstRecord.cursor)
    if (BigInt(subscription.cursor) + 1n >= firstSequence) return

    const lastTrimmedCursor = (firstSequence - 1n).toString()
    subscription.cursor = lastTrimmedCursor
    try {
      subscription.onTrimmed?.({ lastTrimmedCursor })
    } catch (error) {
      console.error("[InMemoryBroker] onTrimmed threw:", error)
    }
  }

  private readForward(
    records: readonly StoredRecord[],
    filters: {
      afterCursor?: string
      limit?: number
      maxBytes?: number
      names?: readonly string[]
      keys?: readonly string[]
    }
  ): BrokerPage {
    const names = filters.names && filters.names.length > 0 ? new Set(filters.names) : undefined
    const keys = filters.keys && filters.keys.length > 0 ? new Set(filters.keys) : undefined
    const { limit = Number.POSITIVE_INFINITY, maxBytes = Number.POSITIVE_INFINITY } = filters
    let bytes = 0
    const afterCursor = filters.afterCursor ? BigInt(filters.afterCursor) : undefined
    const result: BrokerRecord[] = []
    let cursor = filters.afterCursor
    let stoppedAt = records.length

    const start = afterCursor === undefined ? 0 : cursorBoundary(records, afterCursor, true)
    for (let index = start; index < records.length; index += 1) {
      const record = records[index]!
      cursor = record.cursor
      if (!matchesFilters(record, names, keys)) {
        continue
      }
      result.push(toBrokerRecord(record))
      bytes += record.byteSize
      if (result.length >= limit || bytes >= maxBytes) {
        stoppedAt = index + 1
        break
      }
    }

    return {
      records: result,
      cursor,
      hasMore: hasMatchingRecord(records, stoppedAt, records.length, names, keys),
    }
  }

  private readBackward(
    records: readonly StoredRecord[],
    filters: {
      beforeCursor?: string
      limit?: number
      names?: readonly string[]
      keys?: readonly string[]
    }
  ): BrokerPage {
    const names = filters.names && filters.names.length > 0 ? new Set(filters.names) : undefined
    const keys = filters.keys && filters.keys.length > 0 ? new Set(filters.keys) : undefined
    const beforeCursor = filters.beforeCursor ? BigInt(filters.beforeCursor) : undefined
    const reversed: BrokerRecord[] = []
    let cursor = filters.beforeCursor
    let stoppedAt = -1

    const start =
      beforeCursor === undefined
        ? records.length - 1
        : cursorBoundary(records, beforeCursor, false) - 1
    for (let index = start; index >= 0; index -= 1) {
      const record = records[index]!
      cursor = record.cursor
      if (!matchesFilters(record, names, keys)) {
        continue
      }
      reversed.push(toBrokerRecord(record))
      if (filters.limit !== undefined && reversed.length >= filters.limit) {
        stoppedAt = index - 1
        break
      }
    }

    return {
      records: reversed.reverse(),
      cursor,
      hasMore: stoppedAt >= 0 && hasMatchingRecord(records, 0, stoppedAt + 1, names, keys),
    }
  }
}

function matchesFilters(
  record: BrokerRecord,
  names: ReadonlySet<string> | undefined,
  keys: ReadonlySet<string> | undefined
): boolean {
  return (
    (!names || (!!record.name && names.has(record.name))) &&
    (!keys || (!!record.key && keys.has(record.key)))
  )
}

function streamKey(projectId: string, streamId: string): string {
  return `${projectId}\0${streamId}`
}

function forgetExpiredKeys(stream: StoredStream): void {
  const expiredBefore = Date.now() - DEDUPE_WINDOW_MS

  for (const [key, record] of stream.deduped) {
    if (record.publishedAtMs > expiredBefore) return
    stream.deduped.delete(key)
  }
}

function toBrokerRecord(record: StoredRecord): BrokerRecord {
  return {
    streamId: record.streamId,
    cursor: record.cursor,
    name: record.name,
    key: record.key,
    payload: record.payload,
    publishedAt: record.publishedAt,
  }
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

function assertProjectId(projectId: string): void {
  if (projectId.trim().length === 0) {
    throw new BrokerError("projectId must be a non-empty string")
  }
}

function assertStream(stream: BrokerStreamDefinition): void {
  if (stream.id.trim().length === 0) {
    throw new BrokerError("stream.id must be a non-empty string")
  }
}

function assertStreamId(streamId: string): void {
  if (streamId.trim().length === 0) {
    throw new BrokerError("streamId must be a non-empty string")
  }
}

function assertBrokerPayload(payload: unknown): void {
  const reason = getInvalidJsonValueReason(payload, "record.payload")
  if (reason) {
    throw new BrokerError(`record.payload must be a JSON value; ${reason}`)
  }
}

function assertCursor(cursor: string | undefined): void {
  if (cursor === undefined) {
    return
  }

  try {
    if (BigInt(cursor) < 0n) {
      throw new BrokerError("cursor must be non-negative")
    }
  } catch (error) {
    if (error instanceof BrokerError) {
      throw error
    }
    throw new BrokerError("cursor must be a numeric in-memory broker cursor", {
      cause: error,
    })
  }
}

function cursorBoundary(records: readonly StoredRecord[], cursor: bigint, after: boolean): number {
  // Retained cursors remain sorted even after retention removes older records.
  let low = 0
  let high = records.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    const value = BigInt(records[middle]!.cursor)
    if (value < cursor || (after && value === cursor)) {
      low = middle + 1
    } else {
      high = middle
    }
  }
  return low
}

function hasMatchingRecord(
  records: readonly StoredRecord[],
  start: number,
  end: number,
  names?: ReadonlySet<string>,
  keys?: ReadonlySet<string>
): boolean {
  for (let i = start; i < end; i++) {
    if (matchesFilters(records[i]!, names, keys)) return true
  }
  return false
}
