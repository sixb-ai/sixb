import {
  isStoredLogLine,
  type LogLevel,
  type LogRunRef,
  type SixbRunKind,
  type StoredLogLine,
} from "@sixb/core/logging"
import type { Client } from "./generated/client"
import {
  createReconnectingSocket,
  createSixbWebSocketUrl,
  type ReconnectingSocketState,
} from "./ws-socket"

export type LogSocketState = ReconnectingSocketState

export interface LogSocketOptions {
  readonly kinds?: readonly SixbRunKind[]
  readonly levels?: readonly LogLevel[]
  readonly run?: LogRunRef
  readonly search?: string
  readonly afterCursor?: string
  readonly reconnect?: boolean
  readonly reconnectDelayMs?: number
  /** Override the API base url. Defaults to `client`'s, then the global client config. */
  readonly baseUrl?: string
  /** The client whose API and credential the socket uses. Defaults to the package's shared client. */
  readonly client?: Client
  readonly onLog: (line: StoredLogLine) => void
  readonly onError?: (error: string) => void
  readonly onReset?: (cursor?: string) => void
  readonly onStateChange?: (state: LogSocketState) => void
}

export interface LogSocket {
  close(): void
}

type LogStreamServerMessage =
  | { readonly type: "connected" | "subscribed" | "unsubscribed" }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "logs"; readonly logs: readonly StoredLogLine[] }
  | { readonly type: "reset"; readonly reason: "cursor_expired"; readonly cursor?: string }

export function createLogSocket(options: LogSocketOptions): LogSocket {
  let latestCursor = options.afterCursor

  return createReconnectingSocket({
    url: createSixbLogsWebSocketUrl(options.baseUrl ?? options.client?.getConfig().baseUrl),
    client: options.client,
    reconnect: options.reconnect,
    reconnectDelayMs: options.reconnectDelayMs,
    connectionErrorMessage: "Log websocket connection failed.",
    onError: options.onError,
    onStateChange: options.onStateChange,
    subscribeMessage: () => ({
      type: "subscribe",
      ...(options.kinds?.length ? { kinds: options.kinds } : {}),
      ...(options.levels?.length ? { levels: options.levels } : {}),
      ...(options.run ? { run: options.run } : {}),
      ...(options.search ? { search: options.search } : {}),
      ...(latestCursor ? { afterCursor: latestCursor } : {}),
    }),
    onMessage: (data, sink) => {
      const message = parseLogStreamMessage(data)
      if (!message) return

      if (message.type === "logs") {
        for (const line of message.logs) {
          latestCursor = line.cursor
          options.onLog(line)
        }
      } else if (message.type === "reset") {
        latestCursor = message.cursor
        options.onReset?.(message.cursor)
      } else if (message.type === "error") {
        sink.reportError(message.message)
      }
    },
  })
}

export function createSixbLogsWebSocketUrl(baseUrl?: string): string {
  return createSixbWebSocketUrl("/ws/logs", baseUrl)
}

export function parseLogStreamMessage(value: unknown): LogStreamServerMessage | null {
  if (typeof value !== "string") return null
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }
  if (!isRecord(parsed) || typeof parsed.type !== "string") return null

  if (parsed.type === "logs" && Array.isArray(parsed.logs) && parsed.logs.every(isStoredLogLine)) {
    return { type: "logs", logs: parsed.logs }
  }
  if (parsed.type === "reset" && parsed.reason === "cursor_expired") {
    return {
      type: "reset",
      reason: "cursor_expired",
      cursor: typeof parsed.cursor === "string" ? parsed.cursor : undefined,
    }
  }
  if (parsed.type === "error") {
    return { type: "error", message: String(parsed.message ?? "Log stream error.") }
  }
  if (["connected", "subscribed", "unsubscribed"].includes(parsed.type)) {
    return { type: parsed.type as "connected" | "subscribed" | "unsubscribed" }
  }
  return null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
