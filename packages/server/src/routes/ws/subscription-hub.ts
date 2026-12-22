import { StorageCursorExpiredError } from "@sixb/core/storage"

/** The records viewed and sent at a time. */
const BATCH_RECORDS = 100

/** The wait before a batch: what comes meanwhile goes in the next, and other sockets have their turn. */
const BATCH_PAUSE_MS = 10

/** What a socket may hold before the next batch waits for it to drain. */
const MAX_SOCKET_BUFFERED_BYTES = 1_048_576

/** A socket that took nothing for this long is closed: its client left without saying so. */
const STUCK_AFTER_MS = 30_000

const DRAIN_CHECK_MS = 20

interface HubSocket {
  send(message: string): unknown
  close(code?: number, reason?: string): unknown
  /** The server's own socket, which says how much of what was sent it still holds. */
  readonly raw?: unknown
}

interface HubRecord {
  readonly cursor: string
}

/** A retained stream, the event log or what runs logged, as sockets receive it. */
export interface HubSource<T extends HubRecord, TFilter> {
  /**
   * Delivers the records after `afterCursor`, or those appended after the call. The next page waits
   * for `deliver` to be done with the last. It fails when the stream no longer holds what follows the
   * cursor. `onTrimmed` is called when retention passed the subscription before it delivered every
   * record, between the pages before the gap and those after it.
   */
  subscribe(
    input: TFilter & { readonly afterCursor?: string; readonly onTrimmed: () => void },
    deliver: (records: readonly T[]) => Promise<void>
  ): Promise<() => void>
  /** Socket frames for one batch, in order. */
  frames(records: readonly T[]): readonly unknown[]
  /**
   * Frame for a client that missed records: its cursor left retention, or it fell behind it. Live
   * delivery continues after it.
   */
  expired(): Promise<unknown>
}

/** One socket's view of the stream. */
export interface HubSubscription<T extends HubRecord, TFilter> {
  /** What the source is asked for. */
  readonly filter: TFilter
  /** Starts after this record rather than with what comes next. */
  readonly afterCursor?: string
  /** Leaves out more than the source can. */
  matches?(record: T): boolean
  /**
   * The records of one outgoing batch as this socket may read them, in order: withheld records are
   * left out, the others keep their cursor. It is applied as the batch is sent, so it reflects what
   * the socket may read then, and may wait for what decides it. A batch it fails on is never sent
   * unviewed: the stream closes there, so the client resumes from the last cursor it received. Omit
   * to deliver matching records unchanged.
   */
  view?(records: readonly T[]): readonly T[] | Promise<readonly T[]>
  /** The records viewed and sent at a time. */
  readonly batchRecords?: number
}

/**
 * The sockets that follow a stream. Each has its own subscription, and is sent the next batch once it
 * took the last: a slow one goes at its own pace, reading again from storage what it is late for, so
 * it holds back no other and keeps no more than a page in memory. Only one that takes nothing at all
 * is closed.
 */
export class SubscriptionHub<T extends HubRecord, TFilter = object> {
  private readonly streams = new Map<object, SocketStream<T, TFilter>>()
  private closed = false

  constructor(private readonly source: HubSource<T, TFilter>) {}

  /** Replaces what the socket received before. `onSubscribed` is called before the first record. */
  async subscribe(
    key: object,
    ws: HubSocket,
    subscription: HubSubscription<T, TFilter>,
    onSubscribed: () => void
  ): Promise<void> {
    if (this.closed) throw new Error("Subscription hub is closed")
    this.unsubscribe(key)

    const stream = new SocketStream(ws, this.source, subscription)
    this.streams.set(key, stream)
    await stream.start(onSubscribed)
  }

  unsubscribe(key: object): void {
    this.streams.get(key)?.stop()
    this.streams.delete(key)
  }

  async close(): Promise<void> {
    this.closed = true
    for (const key of this.streams.keys()) this.unsubscribe(key)
  }
}

/** One subscription of one socket. */
class SocketStream<T extends HubRecord, TFilter> {
  private stopped = false
  private unsubscribe: (() => void) | undefined
  /** The last step taken to send something: the next one waits for it. */
  private sending: Promise<void>
  private started: () => void = () => {}

  constructor(
    private readonly ws: HubSocket,
    private readonly source: HubSource<T, TFilter>,
    private readonly subscription: HubSubscription<T, TFilter>
  ) {
    // Records may arrive before `start` said what comes first.
    this.sending = new Promise((resolve) => {
      this.started = resolve
    })
  }

  /** Resolves once in place. A stream stopped meanwhile says nothing. */
  async start(onSubscribed: () => void): Promise<void> {
    try {
      const expired = await this.subscribe()
      if (this.stopped) return

      onSubscribed()
      if (expired) this.send(await this.source.expired())
    } catch (error) {
      if (!this.stopped) throw error
    } finally {
      this.started()
    }
  }

  stop(): void {
    this.stopped = true
    this.unsubscribe?.()
  }

  /** Whether the stream forgot what follows the cursor: it then goes on with what comes next. */
  private async subscribe(): Promise<boolean> {
    const { afterCursor } = this.subscription
    try {
      await this.subscribeFrom(afterCursor)
      return false
    } catch (error) {
      if (afterCursor === undefined || !(error instanceof StorageCursorExpiredError)) throw error

      await this.subscribeFrom(undefined)
      return true
    }
  }

  private async subscribeFrom(afterCursor: string | undefined): Promise<void> {
    const unsubscribe = await this.source.subscribe(
      {
        ...this.subscription.filter,
        ...(afterCursor === undefined ? {} : { afterCursor }),
        onTrimmed: () => void this.next(async () => this.send(await this.source.expired())),
      },
      (records) => this.next(() => this.deliver(records))
    )

    if (this.stopped) unsubscribe()
    else this.unsubscribe = unsubscribe
  }

  /** Runs `step` once the steps before it are done. One that fails closes the stream. */
  private next(step: () => Promise<void>): Promise<void> {
    this.sending = this.sending.then(async () => {
      if (this.stopped) return
      try {
        await step()
      } catch (error) {
        this.fail(1011, error instanceof Error ? error.message : String(error))
      }
    })
    return this.sending
  }

  private async deliver(records: readonly T[]): Promise<void> {
    const { matches, batchRecords = BATCH_RECORDS } = this.subscription
    const matching = matches ? records.filter((record) => matches(record)) : records

    for (let from = 0; from < matching.length; from += batchRecords) {
      await this.drained()
      const batch = await this.viewed(matching.slice(from, from + batchRecords))
      if (this.stopped) return

      if (batch.length === 0) continue
      for (const frame of this.source.frames(batch)) this.send(frame)
    }
  }

  /**
   * Resolves once the socket took enough of what it was sent for more, however long that takes. One
   * that takes nothing any more is closed.
   */
  private async drained(): Promise<void> {
    await pause(BATCH_PAUSE_MS)

    let least = Number.POSITIVE_INFINITY
    let movedAt = Date.now()
    while (!this.stopped) {
      const buffered = bufferedBytes(this.ws)
      if (buffered <= MAX_SOCKET_BUFFERED_BYTES) return

      if (buffered < least) {
        least = buffered
        movedAt = Date.now()
      } else if (Date.now() - movedAt >= STUCK_AFTER_MS) {
        this.fail(1013, "Stream client is too slow; reconnect from the last cursor.")
        return
      }
      await pause(DRAIN_CHECK_MS)
    }
  }

  private async viewed(records: readonly T[]): Promise<readonly T[]> {
    const { view } = this.subscription
    if (!view || this.stopped) return records

    try {
      return await view(records)
    } catch (error) {
      // Fail closed, and close: a client resumes after the last cursor it received, so delivering
      // later batches would skip this one for good. Reconnecting reads it again.
      const message = error instanceof Error ? error.message : String(error)
      console.warn(
        `[SixbServer] Closed a stream subscription at cursor '${records[0]?.cursor}': ${records.length} record(s) could not be viewed: ${message}`
      )
      this.fail(1011, "Stream records could not be viewed; reconnect from the last cursor.")
      return []
    }
  }

  private send(payload: unknown): void {
    if (this.stopped) return
    this.ws.send(JSON.stringify(payload))
  }

  private fail(closeCode: number, message: string): void {
    if (this.stopped) return
    this.stop()

    try {
      this.ws.send(JSON.stringify({ type: "error", message }))
      this.ws.close(closeCode, closeCode === 1013 ? "Stream backpressure" : "Stream failure")
    } catch {
      // Socket is already gone.
    }
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** What was sent and the client did not take yet. */
function bufferedBytes({ raw }: HubSocket): number {
  const socket = raw as { getBufferedAmount?(): number } | undefined
  return socket?.getBufferedAmount?.() ?? 0
}
