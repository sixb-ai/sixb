import {
  type BrokerRecord,
  type BrokerSubscribeOptions,
  waitForSubscriber,
} from "@sixb/core/broker"
import type { RedisBrokerClient, RedisConnectionManager } from "./connection"
import { compareStreamIds } from "./cursor"
import { RedisBrokerError } from "./errors"
import { decodeRecord } from "./serialization"
import type { EnsuredStream } from "./stream-manager"
import { bodyFromEntry, parseXReadEntries, type RedisStreamEntry } from "./stream-replies"
import type { ActiveSubscription } from "./subscription-registry"

/**
 * How long past its block a read may take before its connection counts as dead. A busy API
 * process answers late: at one second, a single slow request had every open subscription
 * reconnect at once, each on a new connection, and the live views it fed fell behind.
 */
const WATCHDOG_GRACE_MS = 10_000
const RETRY_INITIAL_DELAY_MS = 100
const RETRY_MAX_DELAY_MS = 2_000

type RedisSubscriptionConnectionManager = Pick<
  RedisConnectionManager,
  "createSubscriptionClient" | "closeClient"
>

export interface RedisSubscriptionPumpOptions {
  readonly connectionManager: RedisSubscriptionConnectionManager
  readonly client: RedisBrokerClient
  readonly stream: EnsuredStream
  readonly names?: ReadonlySet<string>
  readonly keys?: ReadonlySet<string>
  readonly batchSize: number
  readonly blockMs: number
  readonly handler: (records: readonly BrokerRecord[]) => unknown
  /** When given, each batch read checks whether retention passed the cursor first. */
  readonly onTrimmed?: BrokerSubscribeOptions["onTrimmed"]
}

/** Owns one retained XREAD cursor and replaces its disposable client after connection failure. */
export class RedisSubscriptionPump implements ActiveSubscription {
  private readonly controller = new AbortController()
  private completion: Promise<void> = Promise.resolve()
  private client: RedisBrokerClient
  private cursor = "0-0"
  private started = false

  constructor(private readonly options: RedisSubscriptionPumpOptions) {
    this.client = options.client
  }

  start(cursor: string): void {
    if (this.started || this.controller.signal.aborted) return
    this.started = true
    this.cursor = cursor
    this.completion = this.run()
  }

  stop(): void {
    if (this.controller.signal.aborted) return
    this.controller.abort()
    this.options.connectionManager.closeClient(this.client)
  }

  async drain(): Promise<void> {
    await this.completion
  }

  private async run(): Promise<void> {
    const signal = this.controller.signal
    let retryAttempt = 0

    try {
      while (!signal.aborted) {
        let entries: readonly RedisStreamEntry[]
        let trimmedThrough: string | undefined
        try {
          entries = await this.xread(signal)
          trimmedThrough = entries.length > 0 ? await this.trimmedPastCursor(signal) : undefined
          retryAttempt = 0
        } catch (error) {
          if (signal.aborted) break

          console.error("[RedisBroker] Subscription read failed; reconnecting:", error)
          this.options.connectionManager.closeClient(this.client)
          const replacement = await this.reconnect(retryAttempt, signal)
          if (!replacement) break

          this.client = replacement.client
          retryAttempt = replacement.nextAttempt
          continue
        }

        if (trimmedThrough !== undefined && !signal.aborted) this.reportTrim(trimmedThrough)

        const records = this.decode(entries)
        try {
          if (records.length > 0 && !signal.aborted) {
            await waitForSubscriber(this.options.handler(records), signal)
          }
        } catch {
          // Handler failures are swallowed per the Broker subscribe contract.
        }
        if (signal.aborted) continue
        this.cursor = entries.at(-1)?.id ?? this.cursor
        // Records up to the trim boundary may still be present until the trim after an append
        // removes them; they are out of retention, so the next read starts after the boundary.
        if (trimmedThrough !== undefined && compareStreamIds(this.cursor, trimmedThrough) < 0) {
          this.cursor = trimmedThrough
        }
      }
    } finally {
      this.options.connectionManager.closeClient(this.client)
    }
  }

  private async reconnect(
    attempt: number,
    signal: AbortSignal
  ): Promise<{ readonly client: RedisBrokerClient; readonly nextAttempt: number } | undefined> {
    let nextAttempt = attempt

    while (!signal.aborted) {
      await sleep(retryDelay(nextAttempt), signal)
      nextAttempt += 1
      if (signal.aborted) return undefined

      try {
        const client = await this.options.connectionManager.createSubscriptionClient(signal)
        if (signal.aborted) {
          this.options.connectionManager.closeClient(client)
          return undefined
        }
        return { client, nextAttempt }
      } catch (error) {
        if (!signal.aborted) {
          console.error("[RedisBroker] Failed to reconnect subscription client; retrying:", error)
        }
      }
    }

    return undefined
  }

  private async xread(signal: AbortSignal): Promise<readonly RedisStreamEntry[]> {
    const reply = await this.watched(
      this.client.send("XREAD", [
        "COUNT",
        String(this.options.batchSize),
        "BLOCK",
        String(this.options.blockMs),
        "STREAMS",
        this.options.stream.keys.streamKey,
        this.cursor,
      ]),
      this.options.blockMs + WATCHDOG_GRACE_MS,
      signal
    )
    return parseXReadEntries(reply)
  }

  /**
   * The stream's trim boundary when retention has passed this subscription's cursor: a read after
   * the cursor would be rejected as expired. Checked only for a subscriber that asked to be told.
   */
  private async trimmedPastCursor(signal: AbortSignal): Promise<string | undefined> {
    if (this.options.onTrimmed === undefined) return undefined

    const [lastTrimmedId] = await this.watched(
      this.client.hmget(this.options.stream.keys.metaKey, ["lastTrimmedId"]),
      WATCHDOG_GRACE_MS,
      signal
    )
    if (lastTrimmedId === null || lastTrimmedId === undefined) return undefined
    return compareStreamIds(this.cursor, lastTrimmedId) < 0 ? lastTrimmedId : undefined
  }

  private reportTrim(lastTrimmedCursor: string): void {
    try {
      this.options.onTrimmed?.({ lastTrimmedCursor })
    } catch (error) {
      console.error("[RedisBroker] onTrimmed threw:", error)
    }
  }

  /** Bounds one command on the subscription's connection, which a stall would hold forever. */
  private async watched<T>(
    command: Promise<T>,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined

    try {
      return await Promise.race([
        command,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new RedisBrokerError(
                `Subscription read for stream "${this.options.stream.streamId}" did not finish within ${timeoutMs}ms.`
              )
            )
          }, timeoutMs)
        }),
        new Promise<never>((_resolve, reject) => {
          onAbort = () => reject(new RedisBrokerError("Subscription stopped."))
          signal.addEventListener("abort", onAbort, { once: true })
        }),
      ])
    } catch (error) {
      if (signal.aborted) throw error
      if (error instanceof RedisBrokerError) throw error
      throw new RedisBrokerError(
        `Failed to subscribe to stream "${this.options.stream.streamId}"`,
        { cause: error }
      )
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort)
    }
  }

  private decode(entries: readonly RedisStreamEntry[]): readonly BrokerRecord[] {
    const records: BrokerRecord[] = []

    for (const entry of entries) {
      let record: BrokerRecord
      try {
        record = decodeRecord({
          streamId: this.options.stream.streamId,
          body: bodyFromEntry(entry),
          cursor: entry.id,
          fallbackPublishedAt: new Date().toISOString(),
        })
      } catch (error) {
        console.error("[RedisBroker] Failed to decode subscribed record:", error)
        continue
      }

      if (!matchesFilters(record, this.options.names, this.options.keys)) continue
      records.push(record)
    }

    return records
  }
}

function retryDelay(attempt: number): number {
  return Math.min(RETRY_INITIAL_DELAY_MS * 2 ** attempt, RETRY_MAX_DELAY_MS)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()

  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms)
    function finish(): void {
      clearTimeout(timer)
      signal.removeEventListener("abort", finish)
      resolve()
    }
    signal.addEventListener("abort", finish, { once: true })
  })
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
