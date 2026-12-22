import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import { StorageCursorExpiredError } from "@sixb/core/storage"
import { type HubSubscription, SubscriptionHub } from "../src/routes/ws/subscription-hub"

const MEBIBYTE = 1_048_576

const everything: HubSubscription<TestRecord, object> = { filter: {} }

describe("SubscriptionHub", () => {
  // The hub pauses between batches; `advanceUntil` drives it.
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  // Reproduce: refuse a page past any number of records or bytes, in `deliver`.
  test("sends a burst of any size to a socket that takes it", async () => {
    const { hub, source } = createHub()
    const socket = new TestSocket()
    await hub.subscribe({}, socket, everything, () => undefined)

    const burst = records(5_000, "x".repeat(2_000))
    void source.deliver(burst)
    await advanceUntil(() => socket.sent.length === burst.length)

    expect(socket.sent).toEqual(burst.map(({ cursor }) => cursor))
    expect(socket.closeCode).toBeUndefined()
    await hub.close()
  })

  // Reproduce: drop the wait of `drained`; the server holds the whole burst for the socket. Read
  // `raw.bufferedAmount`, which Bun's sockets do not have, and it never waits either.
  test("waits for a socket that takes long, and closes it only once it takes nothing at all", async () => {
    const { hub, source } = createHub()
    const socket = new TestSocket()
    await hub.subscribe({}, socket, everything, () => undefined)

    socket.buffered = 10 * MEBIBYTE
    void source.deliver(records(150))
    // It takes a little each 29 seconds: slow, for minutes, and still there.
    for (let left = 9; left > 1; left--) {
      await advance(29_000)
      socket.buffered = left * MEBIBYTE
    }
    expect(socket.sent).toEqual([])
    expect(socket.closeCode).toBeUndefined()

    socket.buffered = 0
    await advanceUntil(() => socket.sent.length === 100)
    socket.buffered = 2 * MEBIBYTE
    await advance(29_000)
    expect(socket.closeCode).toBeUndefined()

    await advance(2_000)
    expect(socket.closeCode).toBe(1013)
    expect(socket.sent).toHaveLength(100)
    expect(source.subscribed).toBe(0)
  })

  // Reproduce: subscribe to the source once for every socket; the free one waits for the stuck one.
  test("a stuck socket holds back no other, and is handed nothing more until it moves", async () => {
    const { hub, source } = createHub()
    const [stuck, free] = [new TestSocket(), new TestSocket()]
    stuck.buffered = 2 * MEBIBYTE
    await hub.subscribe(stuck, stuck, everything, () => undefined)
    await hub.subscribe(free, free, everything, () => undefined)

    const taken = source.deliver(records(250))
    const done: number[] = []
    for (const [index, page] of taken.entries()) void page.then(() => done.push(index))
    await advanceUntil(() => free.sent.length === 250)

    expect(stuck.sent).toEqual([])
    expect(done).toEqual([1])
    await hub.close()
  })

  test("a socket that leaves while a record is on its way receives nothing more", async () => {
    const { hub, source } = createHub()
    const socket = new TestSocket()
    await hub.subscribe(socket, socket, everything, () => undefined)

    void source.deliver(records(1))
    hub.unsubscribe(socket)
    await advance(100)

    expect(socket.sent).toEqual([])
    expect(source.subscribed).toBe(0)
  })

  // Reproduce: keep the stream that `subscribe` replaces, or start one stopped meanwhile.
  test("only the latest of two subscriptions that race starts, and none once the socket left", async () => {
    const { hub, source } = createHub()
    const subscribing = Promise.withResolvers<void>()
    source.starting = subscribing.promise
    const [socket, gone] = [new TestSocket(), new TestSocket()]
    const started: string[] = []

    const racing = [
      hub.subscribe(socket, socket, everything, () => started.push("first")),
      hub.subscribe(socket, socket, everything, () => started.push("second")),
      hub.subscribe(gone, gone, everything, () => started.push("gone")),
    ]
    hub.unsubscribe(gone)
    subscribing.resolve()
    await Promise.all(racing)

    expect(started).toEqual(["second"])
    expect(source.subscribed).toBe(1)

    await hub.close()
    expect(source.subscribed).toBe(0)
  })

  // Reproduce: let records through before `started`, in `SocketStream`; the first one comes before
  // the frame that says its cursor expired.
  test("an expired cursor is told once, before what comes next", async () => {
    const { hub, source } = createHub()
    const socket = new TestSocket()
    source.onSubscribe = (input) => {
      if (input.afterCursor !== undefined) throw new StorageCursorExpiredError(input.afterCursor)
      void source.deliver(records(1))
    }

    const reading = Promise.withResolvers<void>()
    source.expiredFrame = reading.promise

    void hub.subscribe({}, socket, { ...everything, afterCursor: "gone" }, () =>
      socket.sent.push("subscribed")
    )
    await advance(100)
    expect(socket.sent).toEqual(["subscribed"])

    reading.resolve()
    await advanceUntil(() => socket.sent.length === 3)

    expect(socket.sent).toEqual(["subscribed", "expired", "0"])
    await hub.close()
  })

  // Reproduce: send the frame of `onTrimmed` at once, past what is being sent; it arrives before the
  // record the view still holds.
  test("tells a socket it missed records after what it was sent before the gap", async () => {
    const { hub, source } = createHub()
    const socket = new TestSocket()
    const firstView = Promise.withResolvers<void>()
    const view = async (batch: readonly TestRecord[]) => {
      if (batch[0]?.cursor === "before") await firstView.promise
      return batch
    }
    await hub.subscribe({}, socket, { ...everything, view }, () => undefined)

    void source.deliver([{ cursor: "before" }])
    source.trim()
    void source.deliver([{ cursor: "after" }])
    await advance(1_000)
    expect(socket.sent).toEqual([])

    firstView.resolve()
    await advanceUntil(() => socket.sent.length === 3)
    expect(socket.sent).toEqual(["before", "expired", "after"])
    await hub.close()
  })

  test("sends what a view leaves of each batch", async () => {
    const { hub, source } = createHub()
    const socket = new TestSocket()
    const view = async (batch: readonly TestRecord[]) =>
      batch.filter(({ cursor }) => cursor !== "1").map((record) => ({ ...record, note: "viewed" }))
    await hub.subscribe(
      {},
      socket,
      { ...everything, view, matches: ({ cursor }) => cursor !== "2" },
      () => undefined
    )

    void source.deliver(records(4))
    await advanceUntil(() => socket.sent.length === 2)
    expect(socket.sent).toEqual(["0", "3"])
    expect(socket.frames.at(-1)).toMatchObject({
      records: [{ note: "viewed" }, { note: "viewed" }],
    })
    await hub.close()
  })

  // Reproduce: send `records` instead of failing in the `catch` of `viewed`; the batch is sent
  // unviewed. Return without failing; the socket stays open and delivers the next batch, past the
  // withheld one.
  test("closes the stream at a batch its view fails on, sending nothing of it or after it", async () => {
    const { hub, source } = createHub()
    const [socket, other] = [new TestSocket(), new TestSocket()]
    const warn = spyOn(console, "warn").mockImplementation(() => undefined)
    let fail = true
    const view = async (batch: readonly TestRecord[]) => {
      if (fail) throw new Error("clearance unavailable")
      return batch
    }

    try {
      await hub.subscribe({}, socket, { ...everything, view }, () => undefined)
      await hub.subscribe({}, other, everything, () => undefined)

      void source.deliver([{ cursor: "1" }])
      await advanceUntil(() => warn.mock.calls.length === 1)
      expect(String(warn.mock.calls[0]?.[0])).toBe(
        "[SixbServer] Closed a stream subscription at cursor '1': 1 record(s) could not be viewed: clearance unavailable"
      )
      expect(socket.closeCode).toBe(1011)

      fail = false
      void source.deliver([{ cursor: "2" }])
      await advanceUntil(() => other.sent.length === 2)
      expect(socket.frames).toEqual([
        {
          type: "error",
          message: "Stream records could not be viewed; reconnect from the last cursor.",
        },
      ])
    } finally {
      warn.mockRestore()
      await hub.close()
    }
  })
})

interface TestRecord {
  readonly cursor: string
  readonly note?: string
}

function records(count: number, note?: string): readonly TestRecord[] {
  return Array.from({ length: count }, (_, index) => ({
    cursor: `${index}`,
    ...(note === undefined ? {} : { note }),
  }))
}

interface TestFrame {
  readonly type: string
  readonly message?: string
  readonly records?: readonly TestRecord[]
}

class TestSocket {
  /** What the client did not take yet. */
  buffered = 0
  readonly raw = { getBufferedAmount: () => this.buffered }
  readonly frames: TestFrame[] = []
  /** Everything sent, in order: each record's cursor, and the type of every other frame. */
  readonly sent: string[] = []
  closeCode: number | undefined

  send(message: string): void {
    const frame = JSON.parse(message) as TestFrame
    this.frames.push(frame)
    if (frame.type === "error") return
    this.sent.push(...(frame.records?.map(({ cursor }) => cursor) ?? [frame.type]))
  }

  close(code?: number): void {
    this.closeCode = code
  }
}

interface TestSubscriber {
  readonly deliver: (records: readonly TestRecord[]) => Promise<void>
  readonly onTrimmed: () => void
}

/** A source whose records the test delivers itself. */
class TestSource {
  private readonly subscribers = new Set<TestSubscriber>()
  starting: Promise<void> = Promise.resolve()
  expiredFrame: Promise<void> = Promise.resolve()
  onSubscribe: (input: { readonly afterCursor?: string }) => void = () => {}

  get subscribed(): number {
    return this.subscribers.size
  }

  async subscribe(
    input: { readonly afterCursor?: string; readonly onTrimmed: () => void },
    deliver: TestSubscriber["deliver"]
  ): Promise<() => void> {
    await this.starting
    const subscriber = { deliver, onTrimmed: input.onTrimmed }
    this.subscribers.add(subscriber)
    try {
      this.onSubscribe(input)
    } catch (error) {
      this.subscribers.delete(subscriber)
      throw error
    }
    return () => this.subscribers.delete(subscriber)
  }

  /** Hands a page to every subscriber: each promise resolves once that one is done with it. */
  deliver(page: readonly TestRecord[]): readonly Promise<void>[] {
    return [...this.subscribers].map(({ deliver }) => deliver(page))
  }

  trim(): void {
    for (const { onTrimmed } of this.subscribers) onTrimmed()
  }
}

function createHub(): { readonly hub: SubscriptionHub<TestRecord>; readonly source: TestSource } {
  const source = new TestSource()
  const hub = new SubscriptionHub<TestRecord>({
    subscribe: (input, deliver) => source.subscribe(input, deliver),
    frames: (batch) => [{ type: "records", records: batch }],
    expired: () => source.expiredFrame.then(() => ({ type: "expired" })),
  })
  return { hub, source }
}

/** Advances fake time in steps, letting the hub run between them. */
async function advance(ms: number): Promise<void> {
  const step = Math.max(10, ms / 100)
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    jest.advanceTimersByTime(step)
    await new Promise((resolve) => setImmediate(resolve))
  }
}

async function advanceUntil(condition: () => boolean): Promise<void> {
  for (let step = 0; !condition(); step += 1) {
    if (step === 1_000) throw new Error("[Test] Timed out waiting for the hub")
    await advance(10)
  }
}
