import {
  DiscardPolicy,
  type JetStreamManager,
  jetstreamManager,
  RetentionPolicy,
  StorageType,
  type StreamInfo,
} from "@nats-io/jetstream"
import type { BrokerRetention, BrokerStreamDefinition } from "@sixb/core/broker"
import type { NatsConnectionManager } from "./connection"
import { NatsBrokerError } from "./errors"
import { validateProjectId } from "./project-id"
import { buildStreamSubject, encodeSubjectToken } from "./subjects"

/**
 * Build the JetStream stream name for a broker stream.
 *
 * Format: `SIXB_BRK_{namespace}_{projectId}_{encodedStreamId}`. The `BRK_`
 * infix distinguishes broker streams from older event streams and leaves
 * room for other Sixb-owned JetStream resources.
 */
export function streamNameFor(namespace: string, projectId: string, streamId: string): string {
  return `SIXB_BRK_${namespace}_${projectId}_${encodeSubjectToken(streamId)}`
}

/**
 * Owns JetStream stream provisioning on behalf of NatsBroker.
 *
 * Each Sixb project and broker stream id maps to its own JetStream stream.
 * That gives events, future agent messages, and any other broker-backed lanes
 * independent retention, replay, and purging semantics. The manager caches
 * stream names it has already verified, with their limits, so repeat
 * append/read/subscribe calls do not pay a JetStream admin round trip.
 *
 * Concurrency: `ensureStream` may be called concurrently for the same
 * projectId and stream id. `jsm.streams.add()` is idempotent on the server, so
 * a racing duplicate create is harmless. We accept the small wasted call over
 * introducing an in-process lock.
 */
export class StreamManager {
  private readonly connectionManager: NatsConnectionManager
  private readonly namespace: string
  /** Verified stream names, with the limits this process ensured them with when it did. */
  private readonly knownStreams = new Map<string, RetentionConfig | undefined>()
  private jsmPromise: Promise<JetStreamManager> | undefined

  constructor(options: { connectionManager: NatsConnectionManager; namespace: string }) {
    this.connectionManager = options.connectionManager
    this.namespace = options.namespace
  }

  /**
   * Ensures the broker stream exists and returns its JetStream stream name.
   *
   * An existing stream takes the retention limits it is ensured with, so a limit added later
   * applies to streams earlier runtimes created; its other settings are left as they are. Set
   * limits through the broker's `streamRetention` rather than on the stream.
   */
  async ensureStream(projectId: string, stream: BrokerStreamDefinition): Promise<string> {
    validateProjectId(projectId)
    assertStream(stream)
    const name = streamNameFor(this.namespace, projectId, stream.id)
    const limits = toRetentionConfig(stream.retention)

    const known = this.knownStreams.get(name)
    if (known !== undefined && sameLimits(known, limits)) {
      return name
    }

    const jsm = await this.getJsm()
    const existing = await this.inspect(jsm, name)

    if (existing === null) {
      try {
        await jsm.streams.add({
          name,
          subjects: [buildStreamSubject(this.namespace, projectId, stream.id)],
          storage: StorageType.File,
          retention: RetentionPolicy.Limits,
          discard: DiscardPolicy.Old,
          ...limits,
        })
      } catch (error) {
        // A concurrent call may have created the stream between info() and add().
        // Accept that and proceed; genuine creation failures are rethrown.
        if (!isStreamAlreadyExistsError(error)) {
          throw new NatsBrokerError(`Failed to create stream "${name}"`, { cause: error })
        }
      }
    } else if (!sameLimits(existing.config, limits)) {
      try {
        await jsm.streams.update(name, limits)
      } catch (error) {
        throw new NatsBrokerError(`Failed to update the retention of stream "${name}"`, {
          cause: error,
        })
      }
    }

    this.knownStreams.set(name, limits)
    return name
  }

  async getExistingStream(projectId: string, streamId: string): Promise<string | null> {
    validateProjectId(projectId)
    assertStreamId(streamId)
    const name = streamNameFor(this.namespace, projectId, streamId)

    if (this.knownStreams.has(name)) {
      return name
    }

    const existing = await this.inspect(await this.getJsm(), name)
    if (existing === null) return null
    this.knownStreams.set(name, undefined)
    return name
  }

  /** The stream's info, or null when it does not exist. */
  private async inspect(jsm: JetStreamManager, name: string): Promise<StreamInfo | null> {
    try {
      return await jsm.streams.info(name)
    } catch (error) {
      if (isStreamNotFoundError(error)) return null
      throw new NatsBrokerError(`Failed to inspect stream "${name}"`, { cause: error })
    }
  }

  private async getJsm(): Promise<JetStreamManager> {
    if (this.jsmPromise !== undefined) {
      return this.jsmPromise
    }
    this.jsmPromise = (async () => {
      const nc = await this.connectionManager.connect()
      return jetstreamManager(nc)
    })()
    try {
      return await this.jsmPromise
    } catch (error) {
      this.jsmPromise = undefined
      throw error
    }
  }
}

function assertStream(stream: BrokerStreamDefinition): void {
  if (stream.id.trim().length === 0) {
    throw new NatsBrokerError("stream.id must be a non-empty string")
  }
}

function assertStreamId(streamId: string): void {
  if (streamId.trim().length === 0) {
    throw new NatsBrokerError("streamId must be a non-empty string")
  }
}

interface RetentionConfig {
  readonly max_age: number
  readonly max_bytes: number
  readonly max_msgs: number
}

function sameLimits(left: RetentionConfig, right: RetentionConfig): boolean {
  return (
    left.max_age === right.max_age &&
    left.max_bytes === right.max_bytes &&
    left.max_msgs === right.max_msgs
  )
}

function toRetentionConfig(retention: BrokerRetention | undefined): RetentionConfig {
  // JetStream uses 0/-1 as "unlimited" sentinels. Broker retention stays
  // optional so callers can choose unbounded streams, but events runtime usage
  // passes an explicit short maxAgeMs by default.
  return {
    max_age: retention?.maxAgeMs === undefined ? 0 : Math.max(1, retention.maxAgeMs) * 1_000_000,
    max_bytes: retention?.maxBytes === undefined ? -1 : Math.max(0, retention.maxBytes),
    max_msgs: retention?.maxRecords === undefined ? -1 : Math.max(0, retention.maxRecords),
  }
}

/**
 * Detect a "stream not found" error from jsm.streams.info without coupling to
 * the library's error-class import path, which has varied across nats.js 3.x
 * minor releases.
 */
function isStreamNotFoundError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false
  }
  const message = (error as { message?: unknown }).message
  const code = (error as { code?: unknown }).code
  const apiError = (error as { api_error?: { err_code?: unknown } }).api_error
  if (typeof message === "string" && /stream not found/i.test(message)) {
    return true
  }
  if (code === 404) {
    return true
  }
  if (apiError !== undefined && apiError.err_code === 10059) {
    // 10059 is the JetStream API error code for "stream not found".
    return true
  }
  return false
}

/**
 * Detect a "stream name already in use" conflict from jsm.streams.add. This
 * can happen when a concurrent call created the stream between our info() and
 * add() calls.
 */
function isStreamAlreadyExistsError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false
  }
  const message = (error as { message?: unknown }).message
  const apiError = (error as { api_error?: { err_code?: unknown } }).api_error
  if (typeof message === "string" && /already in use|already exists/i.test(message)) {
    return true
  }
  if (apiError !== undefined && apiError.err_code === 10058) {
    // 10058 is the JetStream API error code for "stream name in use".
    return true
  }
  return false
}
