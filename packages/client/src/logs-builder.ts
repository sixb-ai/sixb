import {
  type LogLevel,
  logLevelsAtOrAbove,
  type LogRunRef,
  type SixbRunKind,
  type StoredLogLine,
} from "@sixb/core/logging"
import { hasClientSharedAuthority, SHARED_ACCESS_REALTIME_UNAVAILABLE } from "./client-authority"
import { listLogs } from "./generated"
import type { Client } from "./generated/client"
import { client as generatedClient } from "./generated/client.gen"
import { createLogSocket, type LogSocketState } from "./logs-transport"

export interface LogsFilterIR {
  readonly kinds?: readonly SixbRunKind[]
  readonly run?: LogRunRef
  /** This level and those above it. */
  readonly level?: LogLevel
  /** These levels only. Takes the place of `level`. */
  readonly levels?: readonly LogLevel[]
  readonly search?: string
}

export interface LogSubscribeOptions {
  readonly afterCursor?: string
  readonly reconnect?: boolean
  readonly reconnectDelayMs?: number
  readonly onError?: (error: string) => void
  readonly onReset?: (cursor?: string) => void
  readonly onStateChange?: (state: LogSocketState) => void
}

/** Lines stored in a span of time: `from` is in it, `to` is not. */
export interface LogsTimeOptions {
  readonly from?: Date
  readonly to?: Date
}

export interface LogsReadOptions extends LogsTimeOptions {
  readonly afterCursor?: string
  readonly limit?: number
}

export interface LogsTailOptions extends LogsTimeOptions {
  readonly beforeCursor?: string
  readonly limit?: number
}

export interface SixbLogsPage {
  readonly lines: readonly StoredLogLine[]
  /** Forward cursor for `.read()`, backward pagination cursor for `.tail()`. */
  readonly cursor?: string
  readonly hasMore: boolean
}

export interface SixbLogsClientOptions {
  /** HTTP client override for reads. The WebSocket uses its base URL and credential too. */
  readonly client?: Client
}

export interface LogsBuilder {
  readonly ir: LogsFilterIR
  level(level: LogLevel): LogsBuilder
  /** These levels only, where `level` takes those above it too. */
  levels(...levels: readonly LogLevel[]): LogsBuilder
  /**
   * Lines that hold this text, in any case: in their message, their fields, or the ids of the run,
   * the step and the definition that wrote them.
   */
  search(text: string): LogsBuilder
  subscribe(handler: (line: StoredLogLine) => void, options?: LogSubscribeOptions): () => void
  read(options?: LogsReadOptions): Promise<SixbLogsPage>
  tail(options?: LogsTailOptions): Promise<SixbLogsPage>
}

export interface RunScopedLogsBuilder extends LogsBuilder {
  run(runId: string): LogsBuilder
}

class LogsBuilderImpl implements RunScopedLogsBuilder {
  constructor(
    readonly ir: LogsFilterIR,
    private readonly options?: SixbLogsClientOptions
  ) {}

  run(runId: string): LogsBuilder {
    if (typeof runId !== "string" || runId.trim().length === 0) {
      throw new Error("runId must be a non-empty string")
    }
    const kind = this.ir.kinds?.[0]
    if (!kind) {
      throw new Error("run() is only available after selecting a log run kind")
    }
    return this.withFilter({ run: { kind, id: runId } })
  }

  level(level: LogLevel): LogsBuilder {
    return this.withFilter({ level, levels: undefined })
  }

  levels(...levels: readonly LogLevel[]): LogsBuilder {
    return this.withFilter({ level: undefined, levels })
  }

  search(text: string): LogsBuilder {
    return this.withFilter({ search: text })
  }

  subscribe(handler: (line: StoredLogLine) => void, options?: LogSubscribeOptions): () => void {
    const transportClient = this.options?.client ?? generatedClient
    if (hasClientSharedAuthority(transportClient)) {
      options?.onError?.(SHARED_ACCESS_REALTIME_UNAVAILABLE)
      options?.onStateChange?.({
        connected: false,
        reconnecting: false,
        error: SHARED_ACCESS_REALTIME_UNAVAILABLE,
      })
      return () => undefined
    }

    const socket = createLogSocket({
      kinds: this.ir.kinds,
      run: this.ir.run,
      levels: this.ir.level ? logLevelsAtOrAbove(this.ir.level) : this.ir.levels,
      search: this.ir.search,
      afterCursor: options?.afterCursor,
      reconnect: options?.reconnect,
      reconnectDelayMs: options?.reconnectDelayMs,
      client: transportClient,
      onLog: handler,
      onError: options?.onError,
      onReset: options?.onReset,
      onStateChange: options?.onStateChange,
    })
    return () => socket.close()
  }

  async read(options?: LogsReadOptions): Promise<SixbLogsPage> {
    return this.fetchPage({ ...options, direction: "forward" })
  }

  async tail(options?: LogsTailOptions): Promise<SixbLogsPage> {
    return this.fetchPage({ ...options, direction: "backward" })
  }

  private async fetchPage(
    input: LogsReadOptions & LogsTailOptions & { readonly direction: "forward" | "backward" }
  ): Promise<SixbLogsPage> {
    const { data } = await listLogs({
      query: {
        kind: this.ir.run?.kind ?? this.ir.kinds?.[0],
        runId: this.ir.run?.id,
        level: this.ir.level,
        levels: this.ir.levels && [...this.ir.levels],
        search: this.ir.search || undefined,
        from: input.from?.toISOString(),
        to: input.to?.toISOString(),
        direction: input.direction,
        afterCursor: input.afterCursor,
        beforeCursor: input.beforeCursor,
        limit: input.limit,
      },
      ...(this.options?.client ? { client: this.options.client } : {}),
      throwOnError: true,
    })
    return {
      lines: (data?.lines ?? []) as unknown as StoredLogLine[],
      cursor: data?.cursor,
      hasMore: data?.hasMore ?? false,
    }
  }

  private withFilter(delta: Partial<LogsFilterIR>): LogsBuilderImpl {
    return new LogsBuilderImpl({ ...this.ir, ...delta }, this.options)
  }
}

function createBuilder(ir: LogsFilterIR, options?: SixbLogsClientOptions): LogsBuilderImpl {
  return new LogsBuilderImpl(ir, options)
}

/**
 * A selector exists here only once a primitive actually writes logs. `SIXB_RUN_KINDS` is the list of
 * valid kinds, not the list of selectors — a selector that can only ever return nothing is dead API,
 * and adding one later is additive.
 */
export interface SixbLogsApi {
  all(options?: SixbLogsClientOptions): LogsBuilder
  syncs(options?: SixbLogsClientOptions): RunScopedLogsBuilder
  pipelines(options?: SixbLogsClientOptions): RunScopedLogsBuilder
  projections(options?: SixbLogsClientOptions): RunScopedLogsBuilder
  workflows(options?: SixbLogsClientOptions): RunScopedLogsBuilder
  actions(options?: SixbLogsClientOptions): RunScopedLogsBuilder
  agents(options?: SixbLogsClientOptions): RunScopedLogsBuilder
  webhooks(options?: SixbLogsClientOptions): RunScopedLogsBuilder
}

export const logs: SixbLogsApi = {
  all: (options) => createBuilder({}, options),
  syncs: (options) => createBuilder({ kinds: ["sync"] }, options),
  pipelines: (options) => createBuilder({ kinds: ["pipeline"] }, options),
  projections: (options) => createBuilder({ kinds: ["projection"] }, options),
  workflows: (options) => createBuilder({ kinds: ["workflow"] }, options),
  actions: (options) => createBuilder({ kinds: ["action"] }, options),
  agents: (options) => createBuilder({ kinds: ["agent"] }, options),
  webhooks: (options) => createBuilder({ kinds: ["webhook"] }, options),
}
