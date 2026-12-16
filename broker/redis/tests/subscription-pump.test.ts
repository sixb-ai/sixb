import { afterEach, expect, jest, spyOn, test } from "bun:test"
import type { RedisBrokerClient } from "../src/connection"
import { encodeRecord } from "../src/serialization"
import type { EnsuredStream } from "../src/stream-manager"
import { RedisSubscriptionPump, type RedisSubscriptionPumpOptions } from "../src/subscription-pump"

const stream: EnsuredStream = {
  projectId: "project",
  streamId: "stream",
  keys: {
    streamKey: "stream-key",
    metaKey: "meta-key",
    dedupeKey: (idempotencyKey) => `dedupe:${idempotencyKey ?? "_"}`,
  },
  retention: {},
}

afterEach(() => {
  jest.useRealTimers()
})

// Removing the awaited handler in RedisSubscriptionPump makes this read twice while blocked.
test("does not read ahead of an async handler and can stop while it is blocked", async () => {
  let reads = 0
  let delivered = false
  const client = fakeClient(async () => {
    reads += 1
    if (reads > 1) return new Promise(() => {})
    return [
      [
        stream.keys.streamKey,
        [[`${reads}-0`, ["body", encodeRecord({ payload: reads }, new Date().toISOString())]]],
      ],
    ]
  })
  const pump = new RedisSubscriptionPump({
    connectionManager: { createSubscriptionClient: async () => client, closeClient: () => {} },
    client,
    stream,
    batchSize: 1,
    blockMs: 1,
    handler: () => {
      delivered = true
      return new Promise<void>(() => {})
    },
  })
  try {
    pump.start("0-0")
    await waitUntil(() => delivered, 250)
    expect(reads).toBe(1)
  } finally {
    pump.stop()
    await withTimeout(pump.drain(), 250)
  }
})

// Fake timers step through the watchdog bound and the first reconnect delay. Removing the
// watchdog race from `xread`, or raising its bound past the budget, leaves `received` empty.
test("replaces a client when the XREAD watchdog expires", async () => {
  jest.useFakeTimers()
  const errors = spyOn(console, "error").mockImplementation(() => undefined)
  const closedClients = new Set<RedisBrokerClient>()
  const initialClient = fakeClient(() => new Promise<unknown>(() => undefined))
  let replacementReadCount = 0
  const replacementClient = fakeClient(async () => {
    replacementReadCount += 1
    if (replacementReadCount === 1) {
      return [
        [
          stream.keys.streamKey,
          [
            [
              "1-0",
              ["body", encodeRecord({ payload: "after-watchdog" }, "2026-08-14T00:00:00.000Z")],
            ],
          ],
        ],
      ]
    }
    return new Promise<unknown>(() => undefined)
  })
  let replacementCount = 0
  const connectionManager: RedisSubscriptionPumpOptions["connectionManager"] = {
    createSubscriptionClient: async () => {
      replacementCount += 1
      return replacementClient
    },
    closeClient: (client) => {
      closedClients.add(client)
    },
  }
  const received: unknown[] = []
  const pump = new RedisSubscriptionPump({
    connectionManager,
    client: initialClient,
    stream,
    batchSize: 1,
    blockMs: 1,
    handler: (records) => received.push(...records.map((record) => record.payload)),
  })

  try {
    pump.start("0-0")
    await advanceTimersUntil(() => received.length === 1, 11_500)

    expect(received).toEqual(["after-watchdog"])
    expect(replacementCount).toBe(1)
    expect(closedClients.has(initialClient)).toBe(true)
    expect(
      errors.mock.calls.some((args) => args.some((arg) => String(arg).includes("did not finish")))
    ).toBe(true)
  } finally {
    pump.stop()
    try {
      await pump.drain()
    } finally {
      errors.mockRestore()
    }
  }
})

// A busy API process answers a read late. With a one-second grace, one slow request had every
// open subscription reconnect at once, each on a new connection. Removal proof: lower
// WATCHDOG_GRACE_MS back to 1_000; the late read is abandoned and its client replaced.
test("keeps a subscription whose read answers seconds late", async () => {
  jest.useFakeTimers()
  const errors = spyOn(console, "error").mockImplementation(() => undefined)
  let reads = 0
  const client = fakeClient(
    () =>
      new Promise<unknown>((resolve) => {
        reads += 1
        if (reads > 1) return
        setTimeout(
          () =>
            resolve([
              [
                stream.keys.streamKey,
                [["1-0", ["body", encodeRecord({ payload: "late" }, "2026-08-14T00:00:00.000Z")]]],
              ],
            ]),
          3_000
        )
      })
  )
  let replacements = 0
  const received: unknown[] = []
  const pump = new RedisSubscriptionPump({
    connectionManager: {
      createSubscriptionClient: async () => {
        replacements += 1
        return client
      },
      closeClient: () => undefined,
    },
    client,
    stream,
    batchSize: 1,
    blockMs: 1_000,
    handler: (records) => received.push(...records.map((record) => record.payload)),
  })

  try {
    pump.start("0-0")
    await advanceTimersUntil(() => received.length === 1, 4_000)

    expect(received).toEqual(["late"])
    expect(replacements).toBe(0)
    expect(errors).not.toHaveBeenCalled()
  } finally {
    pump.stop()
    try {
      await pump.drain()
    } finally {
      errors.mockRestore()
    }
  }
})

test("drains promptly when stopped during a pending reconnect", async () => {
  jest.useFakeTimers()
  const errors = spyOn(console, "error").mockImplementation(() => undefined)
  const initialClient = fakeClient(async () => {
    throw new Error("connection lost")
  })
  let notifyReconnect!: (signal: AbortSignal | undefined) => void
  const reconnectStarted = new Promise<AbortSignal | undefined>((resolve) => {
    notifyReconnect = resolve
  })
  const connectionManager: RedisSubscriptionPumpOptions["connectionManager"] = {
    createSubscriptionClient: (signal) => {
      notifyReconnect(signal)
      return new Promise<RedisBrokerClient>((_resolve, reject) => {
        if (signal === undefined) return
        const onAbort = () => reject(new Error("connection aborted"))
        signal.addEventListener("abort", onAbort, { once: true })
        if (signal.aborted) onAbort()
      })
    },
    closeClient: () => undefined,
  }
  const pump = new RedisSubscriptionPump({
    connectionManager,
    client: initialClient,
    stream,
    batchSize: 1,
    blockMs: 1,
    handler: () => undefined,
  })

  try {
    let signal: AbortSignal | undefined
    void reconnectStarted.then((started) => {
      signal = started
    })
    pump.start("0-0")
    await advanceTimersUntil(() => signal !== undefined, 500)

    pump.stop()
    await pump.drain()
  } finally {
    pump.stop()
    errors.mockRestore()
  }
})

// Removal proof: drop the boundary read before XREAD in RedisSubscriptionPump and judge the gap by
// the read after it alone; the boundary that moved into the records just read reports a gap.
test("tells a subscriber of the records retention discarded before its read, and no others", async () => {
  const trims = await trimsReported([
    // Retention moved into the records just read, after the read: nothing was missed.
    { before: "3-0", entries: ["5-0", "6-0"], after: "5-0" },
    // Records after 6-0 were discarded before the read, which starts at 9-0.
    { before: "8-0", entries: ["9-0"], after: "8-0" },
    // Records after 9-0 were discarded while the read ran, all of them before what it returned.
    { before: "8-0", entries: ["12-0"], after: "11-0" },
  ])

  expect(trims).toEqual(["8-0", "11-0"])
})

interface ScriptedRead {
  /** The trim boundary before the read, then after it. */
  readonly before: string
  readonly after: string
  readonly entries: readonly string[]
}

/** The trims a pump starting at 4-0 reports across these reads, read in turn. */
async function trimsReported(reads: readonly ScriptedRead[]): Promise<readonly string[]> {
  let read = 0
  let boundaryReads = 0
  const trims: string[] = []
  const client: RedisBrokerClient = {
    ...fakeClient(async () => {
      const next = reads[read++]
      if (!next) return new Promise(() => {})
      return [
        [
          stream.keys.streamKey,
          next.entries.map((id) => [
            id,
            ["body", encodeRecord({ payload: id }, new Date().toISOString())],
          ]),
        ],
      ]
    }),
    hmget: async () => {
      const scripted = reads[Math.floor(boundaryReads / 2)]
      const boundary = boundaryReads % 2 === 0 ? scripted?.before : scripted?.after
      boundaryReads += 1
      return [boundary ?? null]
    },
  }
  let delivered = 0
  const pump = new RedisSubscriptionPump({
    connectionManager: { createSubscriptionClient: async () => client, closeClient: () => {} },
    client,
    stream,
    batchSize: 10,
    blockMs: 1,
    handler: () => {
      delivered += 1
    },
    onTrimmed: (trim) => trims.push(trim.lastTrimmedCursor),
  })
  try {
    pump.start("4-0")
    await waitUntil(() => delivered === reads.length, 250)
    return trims
  } finally {
    pump.stop()
    await withTimeout(pump.drain(), 250)
  }
}

function fakeClient(send: RedisBrokerClient["send"]): RedisBrokerClient {
  return {
    connect: async () => undefined,
    close: () => undefined,
    exists: async () => false,
    hmget: async () => [],
    send,
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw new Error(`Timed out after ${timeoutMs}ms`)
}

/** Under fake timers: advances the clock in 50ms steps, settling work between them. */
async function advanceTimersUntil(predicate: () => boolean, budgetMs: number): Promise<void> {
  for (let elapsed = 0; elapsed <= budgetMs; elapsed += 50) {
    await new Promise((resolve) => setImmediate(resolve))
    if (predicate()) return
    jest.advanceTimersByTime(50)
  }
  throw new Error(`Condition did not hold within ${budgetMs}ms of fake time`)
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
