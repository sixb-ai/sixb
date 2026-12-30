import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { createSixbClient } from "../src/api"
import type { Client } from "../src/generated/client"
import { logs, type SixbLogLine } from "../src/logs"
import { parseLogStreamMessage } from "../src/logs-transport"

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  readonly sent: string[] = []
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(
    readonly url: string,
    readonly protocols?: string | string[]
  ) {
    FakeWebSocket.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.closed = true
    this.onclose?.()
  }
}

function line(cursor: string, message = "hello"): SixbLogLine {
  return {
    cursor,
    level: "info",
    message,
    at: "2026-01-01T00:00:00.000Z",
    context: { run: { kind: "workflow", id: "wf-1" } },
  }
}

function fakeClient() {
  const calls: Array<{ method: "get" | "post"; options: Record<string, unknown> }> = []
  const client = {
    getConfig: () => ({ baseUrl: "https://api.example.test" }),
    get: async (options: Record<string, unknown>) => {
      calls.push({ method: "get", options })
      return {
        data: { lines: [line("c1")], cursor: "c1", hasMore: false, count: 1 },
      }
    },
  } as unknown as Client
  return { client, calls }
}

describe("logs builder", () => {
  test("keeps run kinds explicit and composes immutable server filters", () => {
    const base = logs.workflows()
    const scoped = base.run("wf-1").level("warn")
    expect(base.ir).toEqual({ kinds: ["workflow"] })
    expect(scoped.ir).toEqual({
      kinds: ["workflow"],
      run: { kind: "workflow", id: "wf-1" },
      level: "warn",
    })
    expect(logs.all().ir).toEqual({})
    expect(() => logs.workflows().run("")).toThrow("runId must be a non-empty string")
    expect(() => logs.workflows().run("   ")).toThrow("runId must be a non-empty string")
  })

  test("reads the levels named, what a search finds, and a span of time", async () => {
    const fake = fakeClient()
    const builder = logs.projections({ client: fake.client }).level("info").levels("warn")
    const from = new Date("2026-01-01T00:00:00.000Z")

    await builder.search("page 2").tail({ from })
    expect(fake.calls[0]?.options.query).toMatchObject({
      kind: "projection",
      level: undefined,
      levels: ["warn"],
      search: "page 2",
      from: "2026-01-01T00:00:00.000Z",
      to: undefined,
    })
  })

  test("returns the complete page contract for forward and recent reads", async () => {
    const fake = fakeClient()
    const builder = logs.workflows({ client: fake.client }).run("wf-1").level("info")

    expect(await builder.read({ afterCursor: "c0", limit: 20 })).toEqual({
      lines: [line("c1")],
      cursor: "c1",
      hasMore: false,
    })
    await builder.tail({ beforeCursor: "c9", limit: 10 })

    expect(fake.calls[0]?.options.query).toEqual({
      kind: "workflow",
      runId: "wf-1",
      level: "info",
      direction: "forward",
      afterCursor: "c0",
      beforeCursor: undefined,
      limit: 20,
    })
    expect(fake.calls[1]?.options.query).toMatchObject({
      direction: "backward",
      beforeCursor: "c9",
    })
  })
})

describe("log transport", () => {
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

  test("does not construct a websocket for an injected shared client", () => {
    const sharedClient = createSixbClient({
      baseUrl: "https://shared.example.test",
      auth: { kind: "shared", grantId: "shr_1" },
      fetch: Object.assign(async () => Response.json({}), { preconnect: fetch.preconnect }),
    })
    const errors: string[] = []
    const states: Array<{ connected: boolean; reconnecting: boolean; error: string | null }> = []

    const unsubscribe = logs.actions({ client: sharedClient }).subscribe(() => undefined, {
      onError: (error) => errors.push(error),
      onStateChange: (state) => states.push(state),
    })

    expect(FakeWebSocket.instances).toHaveLength(0)
    expect(errors).toEqual(["Live updates are unavailable during shared access."])
    expect(states).toEqual([
      {
        connected: false,
        reconnecting: false,
        error: "Live updates are unavailable during shared access.",
      },
    ])
    unsubscribe()
  })

  test("uses the configured API origin and resumes batched frames with cookie auth", () => {
    jest.useFakeTimers()
    const fake = fakeClient()
    const received: SixbLogLine[] = []
    const unsubscribe = logs
      .workflows({ client: fake.client })
      .run("wf-1")
      .level("warn")
      .subscribe((entry) => received.push(entry), { reconnectDelayMs: 1 })

    const first = FakeWebSocket.instances[0]
    if (!first) throw new Error("expected a websocket")
    expect(first.url).toBe("wss://api.example.test/ws/logs")
    expect(first.protocols).toBeUndefined()
    first.onopen?.()
    expect(JSON.parse(first.sent[0])).toEqual({
      type: "subscribe",
      kinds: ["workflow"],
      levels: ["warn", "error"],
      run: { kind: "workflow", id: "wf-1" },
    })

    first.onmessage?.({
      data: JSON.stringify({ type: "logs", logs: [line("c1", "one"), line("c2", "two")] }),
    })
    expect(received.map((entry) => entry.message)).toEqual(["one", "two"])

    first.onclose?.()
    jest.advanceTimersByTime(1)
    const second = FakeWebSocket.instances[1]
    if (!second) throw new Error("expected a reconnect")
    expect(second.protocols).toBeUndefined()
    second.onopen?.()
    expect(JSON.parse(second.sent[0]).afterCursor).toBe("c2")

    unsubscribe()
  })

  test("follows the levels named and what a search finds", () => {
    const { client } = fakeClient()
    const unsubscribe = logs
      .projections({ client })
      .levels("warn")
      .search("page 2")
      .subscribe(() => undefined)

    const [socket] = FakeWebSocket.instances
    if (!socket) throw new Error("expected a websocket")
    socket.onopen?.()
    expect(JSON.parse(socket.sent[0])).toEqual({
      type: "subscribe",
      kinds: ["projection"],
      levels: ["warn"],
      search: "page 2",
    })
    unsubscribe()
  })

  test("validates batched and reset frames", () => {
    expect(parseLogStreamMessage(JSON.stringify({ type: "logs", logs: [line("c1")] }))).toEqual({
      type: "logs",
      logs: [line("c1")],
    })
    expect(
      parseLogStreamMessage(
        JSON.stringify({ type: "reset", reason: "cursor_expired", cursor: "c9" })
      )
    ).toEqual({ type: "reset", reason: "cursor_expired", cursor: "c9" })
    expect(parseLogStreamMessage(JSON.stringify({ type: "logs", logs: [{}] }))).toBeNull()

    const valid = line("c1")
    for (const invalid of [
      { ...valid, level: "fatal" },
      { ...valid, fields: [] },
      { ...valid, context: { ...valid.context, run: { kind: "dataset", id: "ds-1" } } },
      { ...valid, context: { ...valid.context, attempt: "1" } },
    ]) {
      expect(parseLogStreamMessage(JSON.stringify({ type: "logs", logs: [invalid] }))).toBeNull()
    }
  })
})
