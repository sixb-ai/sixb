import type { BrokerStreamDefinition } from "@sixb/core/broker"
import type { RedisBrokerCommandClient, RedisConnectionManager } from "./connection"
import { RedisBrokerError } from "./errors"
import { assertStreamId, type RedisStreamKeys, streamKeysFor, validateProjectId } from "./keys"
import { assertStream, type NormalizedRetention, normalizeRetention } from "./retention"
import { ENSURE_STREAM_SCRIPT } from "./scripts"

export interface EnsuredStream {
  readonly projectId: string
  readonly streamId: string
  readonly keys: RedisStreamKeys
  /**
   * What to ensure the stream with again once Redis has expired its keys: what this process asked
   * `ensureStream()` for, or the stored retention when it found the stream without ensuring it.
   */
  readonly retention: NormalizedRetention
}

/**
 * Owns Redis stream metadata provisioning and local stream-existence cache.
 *
 * Redis creates Stream keys on first XADD, so `ensureStream()` cannot create an
 * empty stream without adding a fake record. The metadata hash is therefore the
 * source of truth for "this broker stream has been ensured".
 *
 * A stream with age retention expires once idle, so the cache can outlive its
 * keys. It stays ensured here: writers `restore()` it, and readers find it empty.
 */
export class StreamManager {
  private readonly connectionManager: RedisConnectionManager
  private readonly prefix: string
  private readonly knownStreams = new Map<string, EnsuredStream>()

  constructor(options: { connectionManager: RedisConnectionManager; prefix: string }) {
    this.connectionManager = options.connectionManager
    this.prefix = options.prefix
  }

  async ensureStream(projectId: string, stream: BrokerStreamDefinition): Promise<EnsuredStream> {
    validateProjectId(projectId)
    assertStream(stream)

    const keys = streamKeysFor(this.prefix, projectId, stream.id)
    const retention = normalizeRetention(stream.retention)
    const cached = this.knownStreams.get(keys.metaKey)
    if (cached !== undefined && sameRetention(cached.retention, retention)) {
      return cached
    }

    await this.connectionManager.useCommandClient(async (client) => {
      try {
        // An existing stream takes the retention it is ensured with, so a limit added later
        // applies to the streams earlier runtimes created.
        await client.send("EVAL", [
          ENSURE_STREAM_SCRIPT,
          "2",
          keys.streamKey,
          keys.metaKey,
          projectId,
          stream.id,
          new Date().toISOString(),
          retention.maxAgeMs === undefined ? "" : String(retention.maxAgeMs),
          retention.maxRecords === undefined ? "" : String(retention.maxRecords),
          retention.maxBytes === undefined ? "" : String(retention.maxBytes),
        ])
      } catch (error) {
        throw new RedisBrokerError(`Failed to ensure stream "${stream.id}"`, { cause: error })
      }
    })

    const ensured = { projectId, streamId: stream.id, keys, retention }
    this.knownStreams.set(keys.metaKey, ensured)
    return ensured
  }

  async getExistingStream(projectId: string, streamId: string): Promise<EnsuredStream | null> {
    validateProjectId(projectId)
    assertStreamId(streamId)

    const keys = streamKeysFor(this.prefix, projectId, streamId)
    const cached = this.knownStreams.get(keys.metaKey)
    if (cached !== undefined) {
      return cached
    }

    const [ensuredId, maxAgeMs, maxRecords, maxBytes] =
      await this.connectionManager.useCommandClient(async (client) => {
        try {
          return await client.hmget(keys.metaKey, [
            "streamId",
            "maxAgeMs",
            "maxRecords",
            "maxBytes",
          ])
        } catch (error) {
          throw new RedisBrokerError(`Failed to inspect stream "${streamId}"`, { cause: error })
        }
      })

    if (ensuredId === null || ensuredId === undefined) {
      return null
    }

    const retention = {
      maxAgeMs: optionalNumber(maxAgeMs),
      maxRecords: optionalNumber(maxRecords),
      maxBytes: optionalNumber(maxBytes),
    }
    const ensured = { projectId, streamId, keys, retention }
    this.knownStreams.set(keys.metaKey, ensured)
    return ensured
  }

  /**
   * Ensures a stream again after Redis expired its keys, with the retention this process knows
   * it by. The old metadata is gone, so this is what a first `ensureStream()` would store.
   */
  async restore(ensured: EnsuredStream): Promise<EnsuredStream> {
    this.knownStreams.delete(ensured.keys.metaKey)
    return this.ensureStream(ensured.projectId, {
      id: ensured.streamId,
      retention: ensured.retention,
    })
  }

  async requireStream(projectId: string, streamId: string): Promise<EnsuredStream> {
    const ensured = await this.getExistingStream(projectId, streamId)
    if (ensured === null) {
      throw new RedisBrokerError(
        `stream '${streamId}' has not been ensured for project '${projectId}'. Call ensureStream() before append or subscribe.`
      )
    }
    return ensured
  }

  async readMetadata(
    client: RedisBrokerCommandClient,
    ensured: EnsuredStream,
    fields: readonly string[]
  ): Promise<ReadonlyMap<string, string>> {
    let reply: Array<string | null>
    try {
      reply = await client.hmget(ensured.keys.metaKey, [...fields])
    } catch (error) {
      throw new RedisBrokerError(`Failed to read stream "${ensured.streamId}" metadata`, {
        cause: error,
      })
    }

    const values = new Map<string, string>()
    for (let index = 0; index < fields.length; index += 1) {
      const value = reply[index]
      if (value !== null) {
        values.set(fields[index]!, value)
      }
    }
    return values
  }
}

function sameRetention(left: NormalizedRetention, right: NormalizedRetention): boolean {
  return (
    left.maxAgeMs === right.maxAgeMs &&
    left.maxRecords === right.maxRecords &&
    left.maxBytes === right.maxBytes
  )
}

function optionalNumber(value: string | null | undefined): number | undefined {
  return value === null || value === undefined ? undefined : Number(value)
}
