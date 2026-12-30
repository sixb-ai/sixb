import type {
  AgentActivityEvent,
  AgentApprovalActivityEvent,
  AgentComputerActivityEvent,
  AgentRunActivityEvent,
  AgentRunStepsEvent,
  AgentRunStreamEvent,
  AgentThreadMovedEvent,
} from "@sixb/core/agents/streams"
// Import the wire validator from the browser-safe streams subpath: the `@sixb/core` root pulls in
// node-only runtime (e.g. `node:crypto`), which breaks browser bundles.
import { isAgentActivityEvent, isAgentRunStreamEvent } from "@sixb/core/agents/streams"
import type { BrokerRecord } from "@sixb/core/broker"
import type { Client } from "./generated/client"
import type { GetAgentRunResponses } from "./generated/types.gen"
import {
  createReconnectingSocket,
  createSixbWebSocketUrl,
  type ReconnectingSocket,
  type ReconnectingSocketState,
} from "./ws-socket"

export type {
  AgentActivityEvent,
  AgentApprovalActivityEvent,
  AgentComputerActivityEvent,
  AgentInboxReadMessage,
  AgentPublishedArtifact,
  AgentRunActivityEvent,
  AgentRunFailure,
  AgentRunStepsEvent,
  AgentRunStepsRead,
  AgentRunStreamEvent,
  AgentThreadMovedEvent,
  ModelUiChunk,
} from "@sixb/core/agents/streams"
export type { ReconnectingSocket, ReconnectingSocketState } from "./ws-socket"

export type AgentRunSnapshot = GetAgentRunResponses[200]

export interface AgentRunStreamRecord extends Omit<BrokerRecord, "payload"> {
  readonly payload: AgentRunStreamEvent
}

export interface AgentRunStreamSubscribeMessage {
  readonly type: "subscribe"
  readonly runId: string
  readonly afterCursor?: string
}

export interface AgentRunStreamReplayMessage {
  readonly type: "replay"
  readonly runId: string
  readonly afterCursor?: string
  readonly limit?: number
}

export interface AgentRunStreamUnsubscribeMessage {
  readonly type: "unsubscribe"
  readonly runId?: string
}

export interface AgentActivityStreamSubscribeMessage {
  readonly type: "subscribe.activity"
}

export type AgentRunStreamClientMessage =
  | AgentRunStreamSubscribeMessage
  | AgentRunStreamReplayMessage
  | AgentRunStreamUnsubscribeMessage
  | AgentActivityStreamSubscribeMessage

export type AgentRunStreamServerMessage =
  /** `heartbeatMs`: how often the server says something from now on, a heartbeat if nothing else. */
  | { readonly type: "connected"; readonly channel?: string; readonly heartbeatMs?: number }
  | { readonly type: "heartbeat" }
  | { readonly type: "subscribed"; readonly runId: string; readonly afterCursor: string | null }
  | {
      readonly type: "replayed"
      readonly runId: string
      readonly afterCursor: string | null
      readonly count: number
    }
  | { readonly type: "unsubscribed"; readonly runId?: string | null }
  /** `partial`: other processes of the project have changes this feed does not carry. */
  | { readonly type: "subscribed.activity"; readonly partial?: true }
  | { readonly type: "unsubscribed.activity" }
  | { readonly type: "activity"; readonly event: AgentActivityEvent }
  | { readonly type: "error"; readonly message: string }
  | { readonly type: "run.snapshot"; readonly run: AgentRunSnapshot }
  /** The turn's finished steps, sent before its live records to a reader who opens it late. */
  | { readonly type: "run.steps"; readonly event: AgentRunStepsEvent }
  | { readonly type: "record"; readonly record: AgentRunStreamRecord }

export function createSixbAgentsWebSocketUrl(baseUrl?: string): string {
  return createSixbWebSocketUrl("/ws/agents", baseUrl)
}

export interface AgentRunSocketOptions {
  readonly runId: string
  readonly afterCursor?: string
  readonly reconnect?: boolean
  readonly reconnectDelayMs?: number
  /** Override the API base url. Defaults to `client`'s, then the global client config. */
  readonly baseUrl?: string
  /** The client whose API and credential the socket uses. Defaults to the package's shared client. */
  readonly client?: Client
  /**
   * Each event in order, with the cursor it was read at. The finished steps a late reader receives
   * first come with the cursor before them: they are not a record of the stream.
   */
  readonly onEvent: (event: AgentRunStreamEvent, cursor: string) => void
  readonly onRunSnapshot?: (run: AgentRunSnapshot) => void
  readonly onError?: (message: string) => void
  readonly onStateChange?: (state: ReconnectingSocketState) => void
}

export interface AgentActivitySocketOptions {
  readonly reconnect?: boolean
  readonly reconnectDelayMs?: number
  /** Override the API base url. Defaults to `client`'s, then the global client config. */
  readonly baseUrl?: string
  /** The client whose API and credential the socket uses. Defaults to the package's shared client. */
  readonly client?: Client
  readonly onActivity: (event: AgentRunActivityEvent) => void
  /** One of a turn's held calls was held, decided, ran, or was set aside. */
  readonly onApprovalActivity?: (event: AgentApprovalActivityEvent) => void
  /**
   * `sixb` opened or closed on one of your computers, in a folder: your threads there are
   * reachable, or not.
   */
  readonly onComputerActivity?: (event: AgentComputerActivityEvent) => void
  /** One of your threads moved to another folder or computer, or to the cloud. */
  readonly onThreadMoved?: (event: AgentThreadMovedEvent) => void
  /**
   * Called after each initial or reconnect subscription, so durable state can be reconciled. Of a
   * `partial` feed, read it again from time to time: the feed does not carry every change.
   */
  readonly onSubscribed?: (subscription: { readonly partial: boolean }) => void
  readonly onError?: (message: string) => void
  readonly onStateChange?: (state: ReconnectingSocketState) => void
}

/**
 * Open a subscribing WebSocket to `/ws/agents` for one run and stream its records to `onEvent`.
 * Tracks the latest cursor across reconnects so no record is replayed. React-free: the
 * `useAgentRunStream` hook is a thin wrapper that mirrors the socket state into React state.
 */
export function createAgentRunSocket(options: AgentRunSocketOptions): ReconnectingSocket {
  let latestCursor = options.afterCursor

  return createReconnectingSocket({
    url: createSixbAgentsWebSocketUrl(options.baseUrl ?? options.client?.getConfig().baseUrl),
    client: options.client,
    reconnect: options.reconnect,
    reconnectDelayMs: options.reconnectDelayMs,
    connectionErrorMessage: "Agent stream websocket connection failed.",
    onError: options.onError,
    onStateChange: options.onStateChange,
    subscribeMessage: () =>
      ({
        type: "subscribe",
        runId: options.runId,
        ...(latestCursor ? { afterCursor: latestCursor } : {}),
      }) satisfies AgentRunStreamSubscribeMessage,
    onMessage: (data, sink) => {
      const message = parseAgentRunStreamServerMessage(data)
      if (!message) return

      if (message.type === "connected") {
        if (message.heartbeatMs !== undefined) sink.expectHeartbeat(message.heartbeatMs)
        return
      }

      if (message.type === "record") {
        latestCursor = message.record.cursor
        options.onEvent(message.record.payload, message.record.cursor)
        return
      }

      if (message.type === "run.steps") {
        options.onEvent(message.event, latestCursor ?? "")
        return
      }

      if (message.type === "run.snapshot") {
        options.onRunSnapshot?.(message.run)
        return
      }

      if (message.type === "error") {
        sink.reportError(message.message)
      }
    },
  })
}

/** Open one project-level lifecycle feed, independent of how many Agent threads are running. */
export function createAgentActivitySocket(options: AgentActivitySocketOptions): ReconnectingSocket {
  return createReconnectingSocket({
    url: createSixbAgentsWebSocketUrl(options.baseUrl ?? options.client?.getConfig().baseUrl),
    client: options.client,
    reconnect: options.reconnect,
    reconnectDelayMs: options.reconnectDelayMs,
    connectionErrorMessage: "Agent activity websocket connection failed.",
    onError: options.onError,
    onStateChange: options.onStateChange,
    subscribeMessage: () =>
      ({ type: "subscribe.activity" }) satisfies AgentActivityStreamSubscribeMessage,
    onMessage: (data, sink) => {
      const message = parseAgentRunStreamServerMessage(data)
      if (!message) return
      if (message.type === "connected") {
        if (message.heartbeatMs !== undefined) sink.expectHeartbeat(message.heartbeatMs)
        return
      }
      if (message.type === "activity") {
        const { event } = message
        if (event.type === "agent.run.activity") options.onActivity(event)
        else if (event.type === "agent.approval.activity") options.onApprovalActivity?.(event)
        else if (event.type === "agent.thread.moved") options.onThreadMoved?.(event)
        else options.onComputerActivity?.(event)
        return
      }
      if (message.type === "subscribed.activity") {
        options.onSubscribed?.({ partial: message.partial === true })
        return
      }
      if (message.type === "error") sink.reportError(message.message)
    },
  })
}

export function parseAgentRunStreamServerMessage(
  value: unknown
): AgentRunStreamServerMessage | null {
  if (typeof value !== "string") {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return null
  }

  if (!isRecord(parsed) || typeof parsed.type !== "string") {
    return null
  }

  if (parsed.type === "record" && isAgentRunStreamRecord(parsed.record)) {
    return { type: "record", record: parsed.record }
  }

  if (parsed.type === "run.snapshot" && isAgentRunSnapshot(parsed.run)) {
    return { type: "run.snapshot", run: parsed.run }
  }

  if (
    parsed.type === "run.steps" &&
    isAgentRunStreamEvent(parsed.event) &&
    parsed.event.type === "agent.ui.steps"
  ) {
    return { type: "run.steps", event: parsed.event }
  }

  if (parsed.type === "error") {
    return { type: "error", message: String(parsed.message ?? "Agent stream error.") }
  }

  if (parsed.type === "activity" && isAgentActivityEvent(parsed.event)) {
    return { type: "activity", event: parsed.event }
  }

  if (parsed.type === "subscribed.activity") {
    return { type: parsed.type, ...(parsed.partial === true ? { partial: true } : {}) }
  }

  if (parsed.type === "unsubscribed.activity") return { type: parsed.type }

  if (parsed.type === "heartbeat") return { type: parsed.type }

  if (parsed.type === "connected") {
    return {
      type: "connected",
      ...(typeof parsed.channel === "string" ? { channel: parsed.channel } : {}),
      ...(typeof parsed.heartbeatMs === "number" ? { heartbeatMs: parsed.heartbeatMs } : {}),
    }
  }

  if (parsed.type === "subscribed") {
    if (typeof parsed.runId !== "string") {
      return null
    }

    return {
      type: "subscribed",
      runId: parsed.runId,
      afterCursor: typeof parsed.afterCursor === "string" ? parsed.afterCursor : null,
    }
  }

  if (parsed.type === "replayed") {
    if (typeof parsed.runId !== "string" || !isFiniteNumber(parsed.count)) {
      return null
    }

    return {
      type: "replayed",
      runId: parsed.runId,
      afterCursor: typeof parsed.afterCursor === "string" ? parsed.afterCursor : null,
      count: parsed.count,
    }
  }

  if (parsed.type === "unsubscribed") {
    return {
      type: "unsubscribed",
      ...(typeof parsed.runId === "string" || parsed.runId === null ? { runId: parsed.runId } : {}),
    }
  }

  return null
}

function isAgentRunSnapshot(value: unknown): value is AgentRunSnapshot {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.projectId === "string" &&
    typeof value.threadId === "string" &&
    typeof value.triggerMessageId === "string" &&
    (value.requestedBy === undefined ||
      (isRecord(value.requestedBy) &&
        typeof value.requestedBy.type === "string" &&
        typeof value.requestedBy.id === "string")) &&
    isDurableAgentRunStatus(value.status) &&
    isFiniteNumber(value.attempt) &&
    typeof value.streamId === "string" &&
    typeof value.createdAt === "string"
  )
}

function isAgentRunStreamRecord(value: unknown): value is AgentRunStreamRecord {
  return (
    isRecord(value) &&
    typeof value.streamId === "string" &&
    typeof value.cursor === "string" &&
    (value.name === undefined || typeof value.name === "string") &&
    (value.key === undefined || typeof value.key === "string") &&
    typeof value.publishedAt === "string" &&
    isAgentRunStreamEvent(value.payload)
  )
}

function isDurableAgentRunStatus(value: unknown): value is AgentRunSnapshot["status"] {
  return (
    value === "queued" ||
    value === "running" ||
    value === "succeeded" ||
    value === "failed" ||
    value === "cancelled"
  )
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}
