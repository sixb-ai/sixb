import { RedisClient, type RedisOptions } from "bun"
import { RedisBrokerError } from "./errors"

export interface RedisBrokerConnectionOptions extends RedisOptions {
  readonly url?: string
  /**
   * Bound on one command through the shared client. Defaults to 30 seconds.
   *
   * Bun bounds connecting with `connectionTimeout` and an idle socket with `idleTimeout`, but
   * neither bounds a command that was sent and never answered.
   */
  readonly commandTimeoutMs?: number
}

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000
const MAX_TIMER_DELAY_MS = 2_147_483_647

export interface RedisBrokerCommandClient {
  exists(key: string): Promise<boolean>
  hmget(key: string, fields: string[]): Promise<Array<string | null>>
  send(command: string, args: string[]): Promise<unknown>
}

export interface RedisBrokerClient extends RedisBrokerCommandClient {
  connect(): Promise<void>
  close(): void
}

type RedisBrokerClientFactory = (
  url: string | undefined,
  options: RedisOptions | undefined
) => RedisBrokerClient

const createRedisBrokerClient: RedisBrokerClientFactory = (url, options) =>
  new RedisClient(url, options)

/**
 * Lazily manages Redis clients for the broker.
 *
 * The main client handles ordinary commands. Blocking `XREAD` subscriptions get
 * dedicated clients so a blocked subscription cannot starve append/read calls.
 */
export class RedisConnectionManager {
  private readonly controller = new AbortController()
  private readonly url: string | undefined
  private readonly options: RedisOptions | undefined
  private readonly commandTimeoutMs: number
  private connectPromise: Promise<RedisBrokerClient> | undefined
  private client: RedisBrokerClient | undefined
  private readonly operations = new Set<Promise<unknown>>()
  private closed = false

  constructor(
    options: RedisBrokerConnectionOptions = {},
    private readonly clientFactory: RedisBrokerClientFactory = createRedisBrokerClient
  ) {
    const { url, commandTimeoutMs, ...redisOptions } = options
    this.url = url
    this.commandTimeoutMs = timerDurationMs(
      commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      "connection.commandTimeoutMs"
    )
    this.options = Object.keys(redisOptions).length === 0 ? undefined : redisOptions
  }

  private async connect(): Promise<RedisBrokerClient> {
    if (this.client !== undefined) {
      // Bun owns reconnects and offline queueing for the client. Keep returning
      // the same main client while it reconnects instead of opening duplicates.
      return this.client
    }
    if (this.connectPromise !== undefined) {
      return this.connectPromise
    }

    const connectPromise = this.openClient("Failed to connect to Redis").then((client) => {
      this.client = client
      this.connectPromise = undefined
      return client
    })
    this.connectPromise = connectPromise

    try {
      return await connectPromise
    } catch (error) {
      if (this.connectPromise === connectPromise) {
        this.connectPromise = undefined
      }
      throw error
    }
  }

  async createSubscriptionClient(signal?: AbortSignal): Promise<RedisBrokerClient> {
    this.assertOpen()
    // A blocking command belongs to one connection generation. Reconnecting the same Bun client
    // can leave its in-flight XREAD promise pending, so subscription pumps replace disposable
    // clients themselves and resume from their retained cursor.
    const client = await this.openClient(
      "Failed to connect Redis subscription client",
      {
        ...this.options,
        autoReconnect: false,
        enableOfflineQueue: false,
      },
      signal
    )
    if (signal?.aborted) {
      this.closeClient(client)
      throw new RedisBrokerError("subscription client connection was aborted")
    }
    if (this.closed) {
      this.closeClient(client)
      this.assertOpen()
    }
    return client
  }

  /**
   * Runs an operation on the shared main client. Operations run at once: the client sends their
   * commands in the order they are made, and matches each reply to its own.
   */
  async useCommandClient<T>(
    operation: (client: RedisBrokerCommandClient) => Promise<T>
  ): Promise<T> {
    this.assertOpen()

    const running = operation(this.sharedCommandClient())
    this.operations.add(running)
    try {
      return await running
    } finally {
      this.operations.delete(running)
    }
  }

  /** Bounds each command on a client its caller owns, such as a subscription's. */
  boundedCommandClient(client: RedisBrokerClient): RedisBrokerCommandClient {
    return commandClient((command, execute) =>
      this.runWithCommandTimeout(client, command, () => execute(client))
    )
  }

  /**
   * Bounds each command on the shared client, and replaces a client that rejects one before sending
   * it. Each command takes the client of its moment, as another operation may have replaced it.
   * Only the command is sent again: replaying the whole operation could duplicate earlier
   * successful writes.
   */
  private sharedCommandClient(): RedisBrokerCommandClient {
    return commandClient(async (command, execute) => {
      for (let attempt = 0; ; attempt++) {
        const client = await this.connect()
        try {
          return await this.runWithCommandTimeout(client, command, () => execute(client))
        } catch (error) {
          if (!isUnsentCommandOnFailedConnection(error)) throw error
          if (this.client === client) this.discardClient(client)
          // One fresh connection attempt per command; a continuing outage must still surface.
          if (attempt === 1) throw error
          this.assertOpen()
        }
      }
    })
  }

  /**
   * Bounds one command so a reply that never arrives cannot hold its caller forever.
   *
   * The timed-out client is discarded rather than reused: its missing reply may still arrive, and
   * a late reply on a shared connection can be matched to the wrong command. The other commands
   * waiting on that connection fail with it.
   */
  private async runWithCommandTimeout<T>(
    client: RedisBrokerClient,
    command: string,
    execute: () => Promise<T>
  ): Promise<T> {
    const timeoutMs = this.commandTimeoutMs
    const pending = execute()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        pending,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            // Before the client closes: closing fails the command too, with an error that does not
            // say it timed out.
            reject(
              new RedisBrokerError(`Redis command ${command} did not respond within ${timeoutMs}ms`)
            )
            this.discardClient(client)
            reportAbandonedCommand(command, pending, timeoutMs)
          }, timeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Closes an unusable client and forgets it when it is the shared command client. */
  private discardClient(client: RedisBrokerClient): void {
    if (this.client === client) {
      this.client = undefined
    }
    this.closeClient(client)
  }

  async close(): Promise<void> {
    if (this.closed) {
      await Promise.allSettled(this.operations)
      return
    }
    this.closed = true
    this.controller.abort()
    await Promise.allSettled(this.operations)

    const client = this.client
    this.client = undefined
    this.connectPromise = undefined
    if (client === undefined) {
      return
    }
    this.closeClient(client)
  }

  closeClient(client: RedisBrokerClient): void {
    try {
      client.close()
    } catch {
      // Closing is best-effort during unsubscribe and broker shutdown.
    }
  }

  private async openClient(
    errorMessage: string,
    options: RedisOptions | undefined = this.options,
    signal?: AbortSignal
  ): Promise<RedisBrokerClient> {
    const client = this.clientFactory(this.url ?? redisUrlFromEnvironment(), options)
    const signals = signal ? [signal, this.controller.signal] : [this.controller.signal]
    let candidateClosed = false
    let onAbort: (() => void) | undefined
    const closeCandidate = (): void => {
      if (candidateClosed) return
      candidateClosed = true
      this.closeClient(client)
    }

    try {
      const connecting = client.connect()
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          closeCandidate()
          reject(new Error("Redis client connection was aborted"))
        }
        for (const activeSignal of signals) {
          activeSignal.addEventListener("abort", onAbort, { once: true })
        }
        if (signals.some((activeSignal) => activeSignal.aborted)) onAbort()
      })
      await Promise.race([connecting, aborted])
      if (signals.some((activeSignal) => activeSignal.aborted)) {
        throw new Error("Redis client connection was aborted")
      }
      return client
    } catch (error) {
      closeCandidate()
      throw new RedisBrokerError(errorMessage, { cause: error })
    } finally {
      if (onAbort !== undefined) {
        for (const activeSignal of signals) {
          activeSignal.removeEventListener("abort", onAbort)
        }
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new RedisBrokerError("broker connection has been closed")
    }
  }
}

/** The commands of a client, each made through `run`. */
function commandClient(
  run: <T>(command: string, execute: (client: RedisBrokerClient) => Promise<T>) => Promise<T>
): RedisBrokerCommandClient {
  return {
    exists: (key) => run("EXISTS", (client) => client.exists(key)),
    hmget: (key, fields) => run("HMGET", (client) => client.hmget(key, fields)),
    send: (command, args) => run(command, (client) => client.send(command, args)),
  }
}

/**
 * Bun rejects this command before enqueueing it when the native client has failed permanently.
 * The code alone is insufficient: other connection-closed errors can reject an in-flight write.
 * Keep this narrow; timeouts, disconnects, and Redis script errors must not replay writes.
 * Verified against Bun 1.5.0's rejection():
 * https://github.com/oven-sh/bun/blob/bun-v1.5.0/src/valkey/client.rs
 */
function isUnsentCommandOnFailedConnection(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === "RedisError" &&
    "code" in error &&
    error.code === "ERR_REDIS_CONNECTION_CLOSED" &&
    error.message === "Connection has failed"
  )
}

/** Reports how an abandoned command ended, once its caller has already been failed. */
function reportAbandonedCommand(
  command: string,
  pending: Promise<unknown>,
  timeoutMs: number
): void {
  pending.then(
    () => {
      console.error(
        `[RedisBroker] ${command} abandoned after ${timeoutMs}ms succeeded afterwards. Its caller already observed a timeout; any side effects may have been applied.`
      )
    },
    (error: unknown) => {
      console.error(
        `[RedisBroker] ${command} abandoned after ${timeoutMs}ms then failed. The bound closed its client, so this may report that close rather than the original fault.`,
        error
      )
    }
  )
}

function timerDurationMs(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_TIMER_DELAY_MS) {
    throw new RedisBrokerError(
      `${name} must be an integer between 1 and ${MAX_TIMER_DELAY_MS} milliseconds.`
    )
  }
  return value
}

function redisUrlFromEnvironment(): string | undefined {
  return process.env["REDIS_URL"] || process.env["VALKEY_URL"]
}
