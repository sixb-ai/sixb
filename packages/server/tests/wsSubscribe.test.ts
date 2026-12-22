import { afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test"
import {
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
  type SixbHostOptions,
} from "@sixb/core"
import type { OntologyMaterializationEvent } from "@sixb/core/storage"
import { logOntologyEvents } from "@sixb/core/testing"
import { parseSubscriptionMessage } from "../src/routes/ws/events"
import { SixbServer } from "../src/server"
import { createTestBrowserPolicy, nextWsMessage } from "./helpers"

const WORKFLOW_EVENT_TYPES = [
  "workflow.run.queued",
  "workflow.run.started",
  "workflow.run.node.started",
  "workflow.run.node.finished",
  "workflow.run.finished",
] as const

describe("parseSubscriptionMessage", () => {
  test.each([
    {
      type: "subscribe",
      topic: "telemetry",
      types: ["telemetry.appended"],
      afterCursor: "10",
      limit: 50,
    },
    { type: "subscribe", topic: "workflows", types: [...WORKFLOW_EVENT_TYPES] },
    { type: "subscribe", topic: "telemetry", objectTypeId: "device", primaryId: "fan-1" },
    { type: "subscribe", topic: "syncs", types: ["sync.run.finished"], runId: "run-1" },
    { type: "unsubscribe" },
  ])("accepts %j", (message) => {
    const parsed: unknown = parseSubscriptionMessage(message)
    expect(parsed).toEqual({ ok: true, data: message })
  })

  test("rejects non-objects, unknown topics, and the removed actions topic", () => {
    expect(parseSubscriptionMessage("subscribe")).toEqual({
      ok: false,
      error: "Message must be a JSON object.",
    })
    expect(parseSubscriptionMessage({ type: "subscribe", topic: "invalid-topic" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("Invalid input"),
    })
    expect(parseSubscriptionMessage({ type: "subscribe", topic: "actions" }).ok).toBe(false)
  })
})

describe("/ws/events subscriptions", () => {
  // A fake-timer test that times out skips its `finally`.
  afterEach(() => jest.useRealTimers())

  test("accepts an immediate subscription while the initial cursor is loading", async () => {
    const storage = new InMemoryStorage()
    const loading = Promise.withResolvers<void>()
    const { end } = storage.events
    storage.events.end = async (input) => {
      await loading.promise
      return end(input)
    }
    await withWsServer(
      async ({ baseUrl }) => {
        const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/events`)

        try {
          const barrier = nextWsMessage(ws)
          ws.addEventListener("open", () => {
            ws.send(JSON.stringify({ type: "subscribe", topic: "objects" }))
            ws.send("not json")
          })
          // The socket handles messages in order, so the reply to the second proves the subscribe
          // arrived while the cursor was still loading.
          expect(await barrier).toEqual({
            type: "error",
            message: "Message must be a JSON object.",
          })

          loading.resolve()
          expect(await nextWsMessage(ws)).toEqual({ type: "connected", channel: "events" })
          expect(await nextWsMessage(ws)).toMatchObject({ type: "subscribed", topic: "objects" })
        } finally {
          ws.close()
        }
      },
      { storage }
    )
  })

  test("reports initialization failures and closes the websocket", async () => {
    const storage = new InMemoryStorage()
    storage.events.end = () => Promise.reject(new Error("latest cursor unavailable"))
    await withWsServer(
      async ({ baseUrl }) => {
        const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/events`)
        const closed = new Promise<void>((resolve) => ws.addEventListener("close", () => resolve()))

        try {
          expect(await nextWsMessage(ws)).toEqual({
            type: "error",
            message: "[SixbServer] Failed to initialize event websocket: latest cursor unavailable",
          })
          await closed
        } finally {
          ws.close()
        }
      },
      { storage }
    )
  })

  test("scopes the stream to one object when objectTypeId/primaryId are set", async () => {
    await withWsServer(async ({ baseUrl, sixb }) => {
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/events`)

      try {
        expect(await nextWsMessage(ws)).toEqual({ type: "connected", channel: "events" })

        await logOntologyEvents(sixb.storage, [
          telemetryEnvelope(sixb.id, "fan-2", 800, "2026-02-18T10:00:10.000Z"),
        ])
        const [matching] = await logOntologyEvents(sixb.storage, [
          telemetryEnvelope(sixb.id, "fan-1", 1200, "2026-02-18T10:00:11.000Z"),
        ])

        ws.send(
          JSON.stringify({
            type: "subscribe",
            topic: "telemetry",
            types: ["telemetry.appended"],
            objectTypeId: "device",
            primaryId: "fan-1",
          })
        )

        expect(await nextWsMessage(ws)).toMatchObject({ type: "subscribed" })
        // The replay is ordered, so fan-1 arriving first proves the earlier fan-2 event was
        // filtered server-side.
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "event",
          event: { cursor: matching?.cursor, payload: { objectId: "fan-1" } },
        })
      } finally {
        ws.close()
      }
    })
  })

  // Reproduce: make `open()` in routes/ws/events.ts subscribe the socket to every event.
  test("scopes run streams by run id", async () => {
    await withWsServer(async ({ baseUrl, sixb }) => {
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/events`)

      try {
        expect(await nextWsMessage(ws)).toEqual({ type: "connected", channel: "events" })

        jest.useFakeTimers()
        await sixb.events.append({
          events: [
            {
              type: "sync.run.finished",
              payload: { syncId: "import-quotes", runId: "run-2", status: "succeeded" },
            },
          ],
        })
        const [matching] = await sixb.events.append({
          events: [
            {
              type: "sync.run.finished",
              payload: { syncId: "import-quotes", runId: "run-1", status: "succeeded" },
            },
          ],
        })
        // Nothing is pushed before the subscription. Run past the hub's pause: an event
        // pushed to the unsubscribed socket would now be sent, ahead of this message's reply.
        jest.advanceTimersByTime(50)
        jest.useRealTimers()
        ws.send("not json")
        expect(await nextWsMessage(ws)).toEqual({
          type: "error",
          message: "Message must be a JSON object.",
        })

        ws.send(
          JSON.stringify({
            type: "subscribe",
            topic: "syncs",
            types: ["sync.run.finished"],
            runId: "run-1",
          })
        )

        // The events written since the socket opened are replayed after the acknowledgement.
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "subscribed",
          topic: "syncs",
          types: ["sync.run.finished"],
        })
        // The earlier run-2 event is filtered out, so the run-1 event is the first one sent.
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "event",
          event: { cursor: matching?.cursor, payload: { syncId: "import-quotes", runId: "run-1" } },
        })
      } finally {
        ws.close()
      }
    })
  })

  // Reproduce: give each subscription of core's `events/service.ts` a feed of its own.
  test("reads the log once for every socket, and stops with the last one", async () => {
    const storage = new InMemoryStorage()
    const read = mock(storage.events.read)
    storage.events.read = read
    const watch = spyOn(storage.wakeups!, "watch")
    await withWsServer(
      async ({ baseUrl, sixb }) => {
        const sockets: WebSocket[] = []
        try {
          for (const url of [0, 1].map(() => `${baseUrl.replace("http://", "ws://")}/ws/events`)) {
            const ws = new WebSocket(url)
            sockets.push(ws)
            expect(await nextWsMessage(ws)).toEqual({ type: "connected", channel: "events" })
            ws.send(JSON.stringify({ type: "subscribe", topic: "telemetry" }))
            expect(await nextWsMessage(ws)).toMatchObject({ type: "subscribed" })
          }

          const delivered = sockets.map((ws) => nextWsMessage(ws))
          read.mockClear()
          const [stored] = await logOntologyEvents(sixb.storage, [
            telemetryEnvelope(sixb.id, "fan-1", 1200, "2026-02-18T10:00:10.000Z"),
          ])
          for (const message of await Promise.all(delivered)) {
            expect(message).toMatchObject({ type: "event", event: { cursor: stored?.cursor } })
          }
          expect(watch).toHaveBeenCalledTimes(1)
          expect(read).toHaveBeenCalledTimes(1)
        } finally {
          for (const ws of sockets) ws.close()
        }
      },
      { storage }
    )
  })

  // On real sockets, as only these say what a client did not take: `getBufferedAmount`. Reproduce:
  // make `bufferedBytes` in subscription-hub.ts answer 0; past 16 MB, Bun drops what it is given for
  // the client that stopped reading, which then misses events for good.
  test("a client that stops reading holds back no other, and misses nothing once it reads again", async () => {
    await withWsServer(async ({ baseUrl, sixb }) => {
      const EVENTS = 5_000
      const reading = await StalledClient.connect(baseUrl)
      const stalled = await StalledClient.connect(baseUrl)

      try {
        await Promise.all([reading, stalled].map((client) => client.received(2)))
        stalled.pause()

        const filler = "x".repeat(4_000)
        for (let from = 0; from < EVENTS; from += 1_000) {
          await sixb.events.append({
            events: Array.from({ length: 1_000 }, (_, index) => ({
              type: "sync.run.finished" as const,
              payload: {
                syncId: `import-${filler}`,
                runId: `${from + index}`,
                status: "succeeded" as const,
              },
            })),
          })
        }
        await reading.received(2 + EVENTS)
        expect(stalled.runIds.length).toBeLessThan(EVENTS)

        stalled.resume()
        await stalled.received(2 + EVENTS)

        const all = Array.from({ length: EVENTS }, (_, index) => `${index}`)
        expect(reading.runIds).toEqual(all)
        expect(stalled.runIds).toEqual(all)
      } finally {
        reading.close()
        stalled.close()
      }
    })
  }, 20_000)

  // Reproduce: drop StorageCursorExpiredError from `subscribe` in subscription-hub.ts. The cursor is
  // one a broker gave, as a tab open across the upgrade still holds.
  test("reports an expired cursor once, then keeps streaming live events", async () => {
    await withWsServer(async ({ baseUrl, sixb }) => {
      const ws = new WebSocket(`${baseUrl.replace("http://", "ws://")}/ws/events`)

      try {
        expect(await nextWsMessage(ws)).toEqual({ type: "connected", channel: "events" })
        ws.send(
          JSON.stringify({ type: "subscribe", topic: "telemetry", afterCursor: "1767225600000-0" })
        )

        expect(await nextWsMessage(ws)).toMatchObject({ type: "subscribed" })
        expect(await nextWsMessage(ws)).toEqual({
          type: "error",
          message:
            "[SixbServer] Event cursor expired; refetch current state. Live events continue.",
        })

        // Reported once: the live event is the next message on the still-open socket.
        const [stored] = await logOntologyEvents(sixb.storage, [
          telemetryEnvelope(sixb.id, "fan-1", 1200, "2026-02-18T10:00:10.000Z"),
        ])
        expect(await nextWsMessage(ws)).toMatchObject({
          type: "event",
          event: { cursor: stored?.cursor },
        })
      } finally {
        ws.close()
      }
    })
  })
})

/** A socket to `/ws/events` the test can stop reading, which a `WebSocket` cannot. */
class StalledClient {
  readonly runIds: string[] = []
  private frames = 0
  private pending = Buffer.alloc(0)
  private upgraded = false
  private readonly waiting = new Set<() => void>()

  private constructor(private readonly socket: { pause(): void; resume(): void; end(): void }) {}

  static async connect(baseUrl: string): Promise<StalledClient> {
    const { hostname, port } = new URL(baseUrl)
    const opened = Promise.withResolvers<StalledClient>()
    let client: StalledClient | undefined

    await Bun.connect({
      hostname,
      port: Number(port),
      socket: {
        open(socket) {
          client = new StalledClient(socket)
          socket.write(
            `GET /ws/events HTTP/1.1\r\nHost: ${hostname}:${port}\r\nUpgrade: websocket\r\n` +
              "Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n" +
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
          )
          // A masked text frame, with a mask of zeros.
          const message = Buffer.from(JSON.stringify({ type: "subscribe", topic: "syncs" }))
          const header = Buffer.from([0x81, 0x80 | message.length, 0, 0, 0, 0])
          socket.write(Buffer.concat([header, message]))
          opened.resolve(client)
        },
        data: (_socket, data) => client?.read(data),
        error: (_socket, error) => opened.reject(error),
      },
    })
    return opened.promise
  }

  pause(): void {
    this.socket.pause()
  }

  resume(): void {
    this.socket.resume()
  }

  close(): void {
    this.socket.end()
  }

  async received(frames: number): Promise<void> {
    while (this.frames < frames) {
      await new Promise<void>((resolve) => this.waiting.add(resolve))
    }
  }

  private read(data: Buffer): void {
    this.pending = Buffer.concat([this.pending, data])
    if (!this.upgraded) {
      const end = this.pending.indexOf("\r\n\r\n")
      if (end < 0) return
      this.upgraded = true
      this.pending = this.pending.subarray(end + 4)
    }

    for (let frame = this.nextFrame(); frame !== null; frame = this.nextFrame()) {
      this.frames += 1
      const { event } = JSON.parse(frame) as { event?: { payload: { runId: string } } }
      if (event) this.runIds.push(event.payload.runId)
    }
    const waiting = [...this.waiting]
    this.waiting.clear()
    for (const resolve of waiting) resolve()
  }

  /** The next whole frame, unmasked as a server sends them. */
  private nextFrame(): string | null {
    const { pending } = this
    if (pending.length < 4) return null
    const short = pending[1]! & 0x7f
    if (short === 127) throw new Error("[Test] No event is this long.")

    const start = short === 126 ? 4 : 2
    const end = start + (short === 126 ? pending.readUInt16BE(2) : short)
    if (pending.length < end) return null

    this.pending = pending.subarray(end)
    return pending.subarray(start, end).toString()
  }
}

function createSixbInstance(options: SixbHostOptions): SixbHost {
  return new SixbHost(options)
}

async function withWsServer(
  run: (context: { baseUrl: string; sixb: SixbHost }) => Promise<void>,
  options: { readonly storage?: InMemoryStorage } = {}
): Promise<void> {
  const sixb = createSixbInstance({
    id: "ws-test-project",
    ontology: [],
    broker: new InMemoryBroker(),
    storage: options.storage ?? new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
  const server = new SixbServer({
    host: sixb,
    hostname: "127.0.0.1",
    port: 0,
    quiet: true,
    browser: createTestBrowserPolicy(),
  })

  await server.start()
  try {
    await run({ baseUrl: `http://127.0.0.1:${server.getPort()}`, sixb })
  } finally {
    await server.stop()
  }
}

function telemetryEnvelope(
  projectId: string,
  objectId: string,
  value: number,
  at: string
): OntologyMaterializationEvent {
  return {
    id: `telemetry-${objectId}-${at}`,
    schemaVersion: 1,
    projectId,
    occurredAt: at,
    correlationId: `correlation-${objectId}-${at}`,
    commitId: `commit-${objectId}-${at}`,
    type: "telemetry.appended",
    topic: "telemetry",
    partitionKey: `device:${objectId}:rpm`,
    payload: {
      objectTypeId: "device",
      objectId,
      propertyId: "rpm",
      count: 1,
      from: at,
      to: at,
      latest: { value, at },
    },
  }
}
