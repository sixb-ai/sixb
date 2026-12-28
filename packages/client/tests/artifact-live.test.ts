import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { ArtifactLiveServerMessage } from "@sixb/core/artifacts/live/protocol"
import { createSixbClient } from "../src/api"
import { type ArtifactLiveSocket, createArtifactLiveSocket } from "../src/artifact-live"
import { SHARED_ACCESS_ENDED, SHARED_ACCESS_ENDED_CLOSE_CODE } from "../src/client-authority"

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  readonly sent: string[] = []
  readyState = 0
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

  close(): void {
    this.readyState = 3
    this.onclose?.()
  }

  /** The server accepts the connection and says it is ready. */
  accept(): void {
    this.readyState = 1
    this.onopen?.()
    this.onmessage?.({ data: JSON.stringify({ type: "connected", channel: "artifacts" }) })
  }
}

const latest = () => {
  const socket = FakeWebSocket.instances.at(-1)
  if (!socket) throw new Error("Expected a websocket.")
  return socket
}

describe("the live artifacts socket", () => {
  let original: typeof WebSocket
  let socket: ArtifactLiveSocket | null

  beforeEach(() => {
    original = globalThis.WebSocket
    socket = null
    FakeWebSocket.instances = []
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
    jest.useFakeTimers()
  })

  afterEach(() => {
    socket?.close()
    globalThis.WebSocket = original
    jest.useRealTimers()
  })

  test("says when the server takes joins, sends on the open connection, and hands messages on", () => {
    const connected: number[] = []
    const received: ArtifactLiveServerMessage[] = []
    socket = createArtifactLiveSocket({
      onConnected: () => connected.push(FakeWebSocket.instances.length),
      onMessage: (message) => received.push(message),
    })
    expect(latest().url).toEndWith("/ws/artifacts")
    // Nothing goes out before the connection is open.
    expect(socket.send({ type: "join", artifactId: "art_1" })).toBe(false)

    latest().accept()
    expect(connected).toEqual([1])
    expect(socket.send({ type: "join", artifactId: "art_1" })).toBe(true)
    expect(latest().sent.map((data) => JSON.parse(data))).toEqual([
      { type: "join", artifactId: "art_1" },
    ])

    latest().onmessage?.({
      data: JSON.stringify({ type: "access", artifactId: "art_1", access: "watch" }),
    })
    latest().onmessage?.({ data: "not json" })
    latest().onmessage?.({ data: JSON.stringify({ type: "subscribed" }) })
    expect(received).toEqual([{ type: "access", artifactId: "art_1", access: "watch" }])
  })

  // Guard proof: drop `sharedAccess` from createArtifactLiveSocket; a guest then opens no socket.
  // Drop the close code's check in ws-socket.ts; a guest whose link ended then reconnects forever.
  test("lets a shared link's guest watch, until its link ends", () => {
    const client = createSixbClient({
      baseUrl: "https://api.example.test",
      auth: { kind: "shared", grantId: "shr_1" },
    })
    const errors: string[] = []
    socket = createArtifactLiveSocket({
      client,
      onConnected: () => {},
      onMessage: () => {},
      onError: (error) => errors.push(error),
    })

    // The grant is named in the URL; its session cookie is the credential.
    expect(new URL(latest().url).searchParams.get("shareGrant")).toBe("shr_1")
    latest().accept()

    const close = latest().onclose as ((event: { code: number }) => void) | null
    close?.({ code: SHARED_ACCESS_ENDED_CLOSE_CODE })
    jest.advanceTimersByTime(60_000)
    expect(FakeWebSocket.instances).toHaveLength(1)
    expect(errors).toEqual([SHARED_ACCESS_ENDED])
  })

  test("reconnects with a wait that doubles until a connection is ready again", () => {
    // Reproduce by dropping maxReconnectDelayMs from createArtifactLiveSocket: every reconnect
    // waits the first delay, and a server that is down is asked twice a second.
    const connected: number[] = []
    socket = createArtifactLiveSocket({
      onConnected: () => connected.push(FakeWebSocket.instances.length),
      onMessage: () => {},
    })
    latest().accept()

    latest().close()
    jest.advanceTimersByTime(499)
    expect(FakeWebSocket.instances).toHaveLength(1)
    jest.advanceTimersByTime(1)
    expect(FakeWebSocket.instances).toHaveLength(2)

    // The server is still down: the next wait is twice as long.
    latest().close()
    jest.advanceTimersByTime(999)
    expect(FakeWebSocket.instances).toHaveLength(2)
    jest.advanceTimersByTime(1)
    expect(FakeWebSocket.instances).toHaveLength(3)

    // Back up: the next drop waits the first delay again, and joins are asked for anew.
    latest().accept()
    expect(connected).toEqual([1, 3])
    latest().close()
    jest.advanceTimersByTime(500)
    expect(FakeWebSocket.instances).toHaveLength(4)
  })

  // 1001 is Caddy's, once a deploy, a preview's included, had it read its routes again.
  test.each([1012, 1001])(
    "hands off within 150ms without reporting reconnecting on a planned close, %d",
    (code) => {
      const connected: number[] = []
      const reconnectingStates: boolean[] = []
      socket = createArtifactLiveSocket({
        onConnected: () => connected.push(FakeWebSocket.instances.length),
        onMessage: () => {},
        onStateChange: (state) => reconnectingStates.push(state.reconnecting),
      })
      latest().accept()

      const close = latest().onclose as ((event: { code: number }) => void) | null
      close?.({ code })
      jest.advanceTimersByTime(150)
      expect(FakeWebSocket.instances).toHaveLength(2)

      latest().accept()
      expect(connected).toEqual([1, 2])
      expect(reconnectingStates.some(Boolean)).toBe(false)
    }
  )
})

/** The packages a module's runtime imports reach, following the repo's own files. */
function packagesReached(entry: string): Set<string> {
  const transpilers = {
    ts: new Bun.Transpiler({ loader: "ts", trimUnusedImports: true }),
    tsx: new Bun.Transpiler({ loader: "tsx", trimUnusedImports: true }),
  }
  const seen = new Set<string>()
  const packages = new Set<string>()
  const queue = [entry]
  while (queue.length > 0) {
    const file = queue.pop() as string
    if (seen.has(file)) continue
    seen.add(file)

    const transpiler = file.endsWith(".tsx") ? transpilers.tsx : transpilers.ts
    for (const { path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
      const resolved = Bun.resolveSync(path, dirname(file))
      if (resolved.includes("/node_modules/")) {
        packages.add(
          path
            .split("/")
            .slice(0, path.startsWith("@") ? 2 : 1)
            .join("/")
        )
      } else if (/\.(ts|tsx)$/.test(resolved)) {
        queue.push(resolved)
      }
    }
  }
  return packages
}

describe("the live socket's package", () => {
  // Reproduce by exporting createArtifactLiveSocket from the client's root, or by importing the
  // messages from @sixb/core/artifacts/live in artifact-live.ts: every app that imports the client
  // loads Yjs.
  test("is loaded apart, and loads no Yjs, nor does the client's root", () => {
    const yjs = ["yjs", "lib0", "y-protocols"]
    for (const entry of ["index.ts", "artifact-live.ts"]) {
      const reached = packagesReached(join(import.meta.dir, "../src", entry))
      expect(yjs.filter((name) => reached.has(name))).toEqual([])
    }
  })
})
