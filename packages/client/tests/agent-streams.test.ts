import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import {
  AGENT_ACTIVITY_STREAM_SCHEMA_VERSION,
  AGENT_RUN_STREAM_SCHEMA_VERSION,
} from "@sixb/core/agents/streams"
import { createAgentActivitySocket, createAgentRunSocket } from "../src/agent-streams"

function runSnapshotFrame(): string {
  return JSON.stringify({
    type: "run.snapshot",
    run: {
      id: "run-1",
      projectId: "proj",
      threadId: "thr-1",
      triggerMessageId: "msg-1",
      requestedBy: { type: "user", id: "usr-1" },
      status: "queued",
      attempt: 0,
      streamId: "agents.runs.run-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  })
}

function agentRecordFrame(cursor: string): string {
  return JSON.stringify({
    type: "record",
    record: {
      streamId: "agent-run:run-1",
      cursor,
      name: "agent.run.started",
      key: "run-1",
      publishedAt: "2026-01-01T00:00:00.000Z",
      payload: {
        schemaVersion: AGENT_RUN_STREAM_SCHEMA_VERSION,
        type: "agent.run.started",
        projectId: "proj",
        runId: "run-1",
        threadId: "thr-1",
        attempt: 1,
        occurredAt: "2026-01-01T00:00:00.000Z",
      },
    },
  })
}

function uiChunkFrame(cursor: string, chunk: Record<string, unknown>): string {
  return JSON.stringify({
    type: "record",
    record: {
      streamId: "agent-run:run-1",
      cursor,
      name: "agent.ui.chunk",
      key: "run-1",
      publishedAt: "2026-01-01T00:00:00.000Z",
      payload: {
        schemaVersion: AGENT_RUN_STREAM_SCHEMA_VERSION,
        type: "agent.ui.chunk",
        projectId: "proj",
        runId: "run-1",
        threadId: "thr-1",
        attempt: 1,
        occurredAt: "2026-01-01T00:00:00.000Z",
        chunkIndex: Number(cursor.slice(1)),
        chunk,
      },
    },
  })
}

function agentActivityFrame(status: "queued" | "running" | "succeeded"): string {
  return JSON.stringify({
    type: "activity",
    event: {
      schemaVersion: AGENT_ACTIVITY_STREAM_SCHEMA_VERSION,
      type: "agent.run.activity",
      projectId: "proj",
      runId: "run-1",
      threadId: "thr-1",
      status,
      attempt: status === "queued" ? 0 : 1,
      occurredAt: "2026-01-01T00:00:00.000Z",
    },
  })
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  readonly sent: string[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(code?: number): void {
    this.closed = true
    ;(this.onclose as ((event?: { readonly code?: number }) => void) | null)?.(
      code === undefined ? undefined : { code }
    )
  }
}

describe("createAgentRunSocket", () => {
  let originalWebSocket: typeof WebSocket

  beforeEach(() => {
    originalWebSocket = globalThis.WebSocket
    FakeWebSocket.instances = []
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
  })

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket
    jest.useRealTimers()
  })

  test("subscribes to the run, delivers records with their cursor, and resumes on reconnect", () => {
    jest.useFakeTimers()
    const received: Array<{ type: string; cursor: string }> = []
    const snapshots: string[] = []
    const socket = createAgentRunSocket({
      runId: "run-1",
      reconnect: true,
      reconnectDelayMs: 1,
      onEvent: (event, cursor) => received.push({ type: event.type, cursor }),
      onRunSnapshot: (run) => snapshots.push(run.status),
    })

    const ws1 = FakeWebSocket.instances[0]
    if (!ws1) throw new Error("expected a websocket")
    expect(ws1.url).toContain("/ws/agents")
    ws1.onopen?.()
    const firstSubscribe = JSON.parse(ws1.sent[0])
    expect(firstSubscribe).toEqual({ type: "subscribe", runId: "run-1" })
    expect(firstSubscribe.afterCursor).toBeUndefined()

    ws1.onmessage?.({ data: runSnapshotFrame() })
    // Regression proof: requiring agentId in the snapshot parser silently drops this frame.
    ws1.onmessage?.({ data: agentRecordFrame("c5") })
    expect(snapshots).toEqual(["queued"])
    expect(received).toEqual([{ type: "agent.run.started", cursor: "c5" }])

    // Connection drops; the socket reconnects and resumes after the last delivered cursor.
    ws1.onclose?.()
    jest.advanceTimersByTime(1)

    const ws2 = FakeWebSocket.instances[1]
    if (!ws2) throw new Error("expected a reconnect")
    ws2.onopen?.()
    expect(JSON.parse(ws2.sent[0]).afterCursor).toBe("c5")

    socket.close()
  })

  test("skips a chunk type from a newer server and keeps streaming", () => {
    const received: Array<{ chunk: unknown; cursor: string }> = []
    const errors: string[] = []
    const socket = createAgentRunSocket({
      runId: "run-1",
      reconnect: false,
      onEvent: (event, cursor) => {
        if (event.type === "agent.ui.chunk") received.push({ chunk: event.chunk, cursor })
      },
      onError: (message) => errors.push(message),
    })

    const ws1 = FakeWebSocket.instances[0]
    if (!ws1) throw new Error("expected a websocket")
    ws1.onopen?.()

    // Regression proof: validate the chunk with `isJsonValue` again in `isAgentRunStreamEvent`;
    // the unknown chunk is then the first one delivered.
    ws1.onmessage?.({ data: uiChunkFrame("c0", { type: "source-url", url: "https://sixb.ai" }) })
    ws1.onmessage?.({ data: uiChunkFrame("c1", { type: "text-delta", id: "text", delta: "Hi" }) })

    expect(received).toEqual([
      { chunk: { type: "text-delta", id: "text", delta: "Hi" }, cursor: "c1" },
    ])
    expect(errors).toEqual([])
    expect(ws1.closed).toBe(false)

    socket.close()
  })

  test("delivers a late reader's finished steps as an event, keeping its place in the stream", () => {
    jest.useFakeTimers()
    const received: Array<{ type: string; cursor: string }> = []
    const socket = createAgentRunSocket({
      runId: "run-1",
      reconnect: true,
      reconnectDelayMs: 1,
      onEvent: (event, cursor) => received.push({ type: event.type, cursor }),
    })

    const ws1 = FakeWebSocket.instances[0]
    if (!ws1) throw new Error("expected a websocket")
    ws1.onopen?.()
    ws1.onmessage?.({
      data: JSON.stringify({
        type: "run.steps",
        event: {
          schemaVersion: AGENT_RUN_STREAM_SCHEMA_VERSION,
          type: "agent.ui.steps",
          projectId: "proj",
          runId: "run-1",
          threadId: "thr-1",
          attempt: 1,
          occurredAt: "2026-01-01T00:00:00.000Z",
          throughChunkIndex: 41,
          chunks: [{ type: "start-step" }, { type: "text-delta", id: "text", delta: "Hi" }],
        },
      }),
    })
    ws1.onmessage?.({ data: uiChunkFrame("c42", { type: "start-step" }) })
    expect(received).toEqual([
      { type: "agent.ui.steps", cursor: "" },
      { type: "agent.ui.chunk", cursor: "c42" },
    ])

    // The steps are no record: a reconnect resumes after the last live record.
    ws1.onclose?.()
    jest.advanceTimersByTime(1)
    const ws2 = FakeWebSocket.instances[1]
    if (!ws2) throw new Error("expected a reconnect")
    ws2.onopen?.()
    expect(JSON.parse(ws2.sent[0]).afterCursor).toBe("c42")

    socket.close()
  })

  test("surfaces server error frames through onError", () => {
    const errors: string[] = []
    const socket = createAgentRunSocket({
      runId: "run-1",
      reconnect: false,
      onEvent: () => {},
      onError: (message) => errors.push(message),
    })

    const ws1 = FakeWebSocket.instances[0]
    if (!ws1) throw new Error("expected a websocket")
    ws1.onopen?.()
    ws1.onmessage?.({ data: JSON.stringify({ type: "error", message: "run gone" }) })
    expect(errors).toEqual(["run gone"])

    socket.close()
  })

  test("subscribes once to project activity and delivers lifecycle changes", () => {
    const received: string[] = []
    let subscribed = 0
    const socket = createAgentActivitySocket({
      reconnect: false,
      onActivity: (event) => received.push(event.status),
      onSubscribed: () => {
        subscribed += 1
      },
    })

    const ws = FakeWebSocket.instances[0]
    if (!ws) throw new Error("expected a websocket")
    ws.onopen?.()
    expect(JSON.parse(ws.sent[0])).toEqual({ type: "subscribe.activity" })

    ws.onmessage?.({ data: JSON.stringify({ type: "subscribed.activity" }) })
    ws.onmessage?.({ data: agentActivityFrame("running") })
    expect(subscribed).toBe(1)
    expect(received).toEqual(["running"])

    socket.close()
  })

  // Reproduce: parse `subscribed.activity` without `partial`; lists are never read again.
  test("says when the activity feed does not carry every change", () => {
    const partial: boolean[] = []
    const socket = createAgentActivitySocket({
      reconnect: false,
      onActivity: () => undefined,
      onSubscribed: (subscription) => partial.push(subscription.partial),
    })

    const ws = FakeWebSocket.instances[0]
    if (!ws) throw new Error("expected a websocket")
    ws.onopen?.()
    ws.onmessage?.({ data: JSON.stringify({ type: "subscribed.activity", partial: true }) })
    ws.onmessage?.({ data: JSON.stringify({ type: "subscribed.activity" }) })
    expect(partial).toEqual([true, false])

    socket.close()
  })

  // Guard proof: empty `PLANNED_CLOSE_CODES` in `ws-socket.ts`; `reconnecting`
  // flips to true at once and the socket waits the full 1000ms reconnect delay.
  test("hands off silently on 1012 Service Restart and resumes from the latest cursor", () => {
    jest.useFakeTimers()
    try {
      const states: Array<{ connected: boolean; reconnecting: boolean; error: string | null }> = []
      const socket = createAgentRunSocket({
        runId: "run-1",
        onEvent: () => {},
        onStateChange: (state) => states.push(state),
      })

      const ws1 = FakeWebSocket.instances[0]!
      ws1.onopen?.()
      ws1.onmessage?.({ data: agentRecordFrame("c1") })

      ws1.close(1012)
      expect(states.some((state) => state.reconnecting)).toBe(false)

      jest.advanceTimersByTime(150)
      expect(FakeWebSocket.instances).toHaveLength(2)
      const ws2 = FakeWebSocket.instances[1]!
      ws2.onopen?.()

      expect(JSON.parse(ws2.sent[0]!)).toEqual({
        type: "subscribe",
        runId: "run-1",
        afterCursor: "c1",
      })
      expect(states.some((state) => state.reconnecting)).toBe(false)
      socket.close()
    } finally {
      jest.useRealTimers()
    }
  })

  test("surfaces reconnecting when a 1012 Service Restart does not recover in time", () => {
    jest.useFakeTimers()
    try {
      const states: Array<{ connected: boolean; reconnecting: boolean; error: string | null }> = []
      const socket = createAgentRunSocket({
        runId: "run-1",
        onEvent: () => {},
        onStateChange: (state) => states.push(state),
      })

      FakeWebSocket.instances[0]!.onopen?.()
      FakeWebSocket.instances[0]!.close(1012)

      jest.advanceTimersByTime(1_499)
      expect(states.at(-1)?.reconnecting).toBe(false)

      jest.advanceTimersByTime(1)
      expect(states.at(-1)?.reconnecting).toBe(true)
      socket.close()
    } finally {
      jest.useRealTimers()
    }
  })

  // Guard proof: drop expectHeartbeat from onMessage in either socket; after its computer slept or
  // changed networks, it listens for minutes to a connection nothing arrives on.
  test.each([
    ["a run's", () => createAgentRunSocket({ runId: "run-1", onEvent: () => {} })],
    ["the activity", () => createAgentActivitySocket({ onActivity: () => {} })],
  ])("replaces %s connection once it goes silent", (_which, open) => {
    jest.useFakeTimers()
    const socket = open()
    const ws1 = FakeWebSocket.instances[0]!
    ws1.onopen?.()
    ws1.onmessage?.({ data: JSON.stringify({ type: "connected", heartbeatMs: 10_000 }) })

    // Alive for as long as anything arrives.
    for (let beat = 0; beat < 10; beat += 1) {
      jest.advanceTimersByTime(10_000)
      ws1.onmessage?.({ data: JSON.stringify({ type: "heartbeat" }) })
    }
    expect(FakeWebSocket.instances).toHaveLength(1)

    jest.advanceTimersByTime(24_000)
    expect(ws1.closed).toBe(false)
    jest.advanceTimersByTime(2_000)
    expect(ws1.closed).toBe(true)
    jest.advanceTimersByTime(1_000)
    expect(FakeWebSocket.instances).toHaveLength(2)

    // Closed by its owner, it is not opened again.
    socket.close()
    jest.advanceTimersByTime(60_000)
    expect(FakeWebSocket.instances).toHaveLength(2)
  })

  test("keeps a silent connection whose server says nothing of heartbeats", () => {
    jest.useFakeTimers()
    const socket = createAgentActivitySocket({ onActivity: () => {} })
    const ws = FakeWebSocket.instances[0]!
    ws.onopen?.()
    ws.onmessage?.({ data: JSON.stringify({ type: "connected", channel: "agents" }) })
    jest.advanceTimersByTime(60 * 60_000)
    expect(ws.closed).toBe(false)
    socket.close()
  })
})
