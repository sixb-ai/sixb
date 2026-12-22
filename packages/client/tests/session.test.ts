import { afterEach, beforeEach, describe, expect, jest, spyOn, test } from "bun:test"
import {
  createSixbClient,
  getAuthSession,
  getSixbSessionAccessToken,
  type SixbSessionStore,
  type SixbSessionTokens,
  signOutSixbSession,
  startSixbDeviceLogin,
} from "../src"
import { createAgentActivitySocket, createAgentRunSocket } from "../src/agent-streams"
import { createEventSocket } from "../src/events-transport"

const baseUrl = "https://api.example.com"

function memoryStore(initial: SixbSessionTokens | null) {
  let tokens = initial
  const store: SixbSessionStore = {
    load: () => tokens,
    save: (next) => {
      tokens = next
    },
    clear: () => {
      tokens = null
    },
  }
  return { store, current: () => tokens }
}

function tokens(generation: number, expiresInMs: number): SixbSessionTokens {
  return {
    accessToken: `access-${generation}`,
    refreshToken: `refresh-${generation}`,
    accessExpiresAt: new Date(Date.now() + expiresInMs).toISOString(),
  }
}

/** A fake Sixb API: `/api/auth/refresh` rotates to the next generation; everything else echoes. */
function fakeApi(options: {
  readonly acceptedAccessToken: () => string
  readonly ended?: boolean
}) {
  const calls: string[] = []
  let generation = 1
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname
    calls.push(`${request.method} ${path} ${request.headers.get("authorization") ?? ""}`.trim())
    if (path === "/api/auth/refresh") {
      if (options.ended) return Response.json({ error: "Invalid refresh token" }, { status: 401 })
      generation += 1
      // Yield a macrotask so concurrent callers reach the store before the rotation is saved.
      await Bun.sleep(0)
      return Response.json({
        accessToken: `access-${generation}`,
        refreshToken: `refresh-${generation}`,
        expiresIn: 900,
      })
    }
    if (request.headers.get("authorization") !== `Bearer ${options.acceptedAccessToken()}`) {
      return Response.json({ error: "Authentication required" }, { status: 401 })
    }
    return Response.json({ authenticated: true, body: await request.text() })
  }
  return { fetch: Object.assign(fetch, { preconnect: () => {} }) as typeof globalThis.fetch, calls }
}

describe("native sessions", () => {
  afterEach(() => jest.useRealTimers())

  // Reproduce: drop the one-second floor from `intervalMs` in session.ts and the second poll goes
  // out before 999ms have passed.
  test("signs a device in by polling once a second until the user approves", async () => {
    jest.useFakeTimers()
    let polls = 0
    const fetch = (async (input: RequestInfo | URL) => {
      const path = new URL(String(input)).pathname
      if (path === "/api/auth/device-authorizations") {
        return Response.json({
          deviceCode: "dva_1.secret",
          userCode: "BCDF-HJKM",
          verificationUri: `${baseUrl}/auth/device`,
          verificationUriComplete: `${baseUrl}/auth/device?user_code=BCDF-HJKM`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          interval: 0,
        })
      }
      polls += 1
      return Response.json(
        polls < 2
          ? { status: "pending" }
          : {
              status: "approved",
              accessToken: "access-1",
              refreshToken: "refresh-1",
              expiresIn: 900,
            }
      )
    }) as typeof globalThis.fetch

    const login = await startSixbDeviceLogin({ baseUrl, clientName: "Acme CLI", fetch })
    expect(login.userCode).toBe("BCDF-HJKM")
    const completion = login.complete()
    await untilTimerPending()
    expect(polls).toBe(1)

    // A server interval below one second is raised to the one-second floor.
    jest.advanceTimersByTime(999)
    await Promise.resolve()
    expect(polls).toBe(1)
    jest.advanceTimersByTime(1)

    expect(await completion).toMatchObject({ accessToken: "access-1", refreshToken: "refresh-1" })
    expect(polls).toBe(2)
  })

  test("refuses a login page on another origin", async () => {
    const fetch = (async () =>
      Response.json({
        deviceCode: "dva_1.secret",
        userCode: "BCDF-HJKM",
        verificationUri: "https://phish.example/auth/device",
        verificationUriComplete: "https://phish.example/auth/device?user_code=BCDF-HJKM",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        interval: 1,
      })) as unknown as typeof globalThis.fetch
    await expect(startSixbDeviceLogin({ baseUrl, clientName: "x", fetch })).rejects.toThrow(
      "not on the Sixb API origin"
    )
  })

  test("sends the session's token on every request and refreshes once for concurrent callers", async () => {
    const { store, current } = memoryStore(tokens(1, 30_000))
    const api = fakeApi({ acceptedAccessToken: () => current()?.accessToken ?? "" })
    const client = createSixbClient({ baseUrl, fetch: api.fetch, auth: { kind: "session", store } })

    // The access token expires within the refresh margin, so both calls wait on one refresh.
    await Promise.all([getAuthSession({ client }), getAuthSession({ client })])

    expect(api.calls.filter((call) => call.startsWith("POST /api/auth/refresh"))).toHaveLength(1)
    expect(api.calls.filter((call) => call.startsWith("GET /api/auth/session"))).toEqual([
      "GET /api/auth/session Bearer access-2",
      "GET /api/auth/session Bearer access-2",
    ])
    expect(current()?.refreshToken).toBe("refresh-2")
  })

  test("retries a rejected request once with refreshed tokens, body included", async () => {
    const { store, current } = memoryStore(tokens(1, 10 * 60_000))
    // The server already rotated this session elsewhere, so access-1 is rejected before it expires.
    const api = fakeApi({
      acceptedAccessToken: () => (current()?.accessToken === "access-1" ? "" : "access-2"),
    })
    const sessionFetch = createSixbClient({
      baseUrl,
      fetch: api.fetch,
      auth: { kind: "session", store },
    }).getConfig().fetch as typeof globalThis.fetch

    const response = await sessionFetch(`${baseUrl}/api/objects/query`, {
      method: "POST",
      body: JSON.stringify({ objectTypeId: "device" }),
    })

    expect(await response.json()).toEqual({
      authenticated: true,
      body: JSON.stringify({ objectTypeId: "device" }),
    })
    expect(api.calls).toEqual([
      "POST /api/objects/query Bearer access-1",
      "POST /api/auth/refresh",
      "POST /api/objects/query Bearer access-2",
    ])
  })

  test("clears the store and reports once when the session has ended", async () => {
    const { store, current } = memoryStore(tokens(1, 1_000))
    const api = fakeApi({ acceptedAccessToken: () => "never", ended: true })
    let ended = 0
    const client = createSixbClient({
      baseUrl,
      fetch: api.fetch,
      auth: { kind: "session", store, onSessionEnded: () => ended++ },
    })

    const results = await Promise.all([getAuthSession({ client }), getAuthSession({ client })])

    expect(results.map((result) => result.response?.status)).toEqual([401, 401])
    expect(current()).toBeNull()
    expect(ended).toBe(1)
  })

  test("never sends the token to another origin", async () => {
    const { store } = memoryStore(tokens(1, 10 * 60_000))
    const api = fakeApi({ acceptedAccessToken: () => "access-1" })
    const sessionFetch = createSixbClient({
      baseUrl,
      fetch: api.fetch,
      auth: { kind: "session", store },
    }).getConfig().fetch as typeof globalThis.fetch

    await sessionFetch("https://cdn.example.com/file.png")

    expect(api.calls).toEqual(["GET /file.png"])
  })

  test("uses tokens another process already refreshed instead of a rotated refresh token", async () => {
    // Reproduce: refresh with the caller's stale tokens in refreshStoredSession; the API then sees
    // refresh-1 again, which past the server's grace window revokes the session.
    let loads = 0
    const store: SixbSessionStore = {
      load: () => (loads++ === 0 ? tokens(1, 30_000) : tokens(2, 10 * 60_000)),
      save: () => {},
      clear: () => {},
    }
    const api = fakeApi({ acceptedAccessToken: () => "access-2" })

    await expect(getSixbSessionAccessToken({ baseUrl, store, fetch: api.fetch })).resolves.toBe(
      "access-2"
    )
    expect(api.calls).toEqual([])
  })

  // Reproduce: refresh without `store.exclusive` in refreshStoredSession; both processes refresh.
  test("processes that share a store through its lock refresh once", async () => {
    const shared = memoryStore(tokens(1, 30_000))
    let turn: Promise<unknown> = Promise.resolve()
    const processStore = (): SixbSessionStore => ({
      ...shared.store,
      exclusive: (work) => {
        const mine = turn.then(work)
        turn = mine.catch(() => {})
        return mine
      },
    })
    const api = fakeApi({ acceptedAccessToken: () => "access-2" })

    const issued = await Promise.all(
      [processStore(), processStore()].map((store) =>
        getSixbSessionAccessToken({ baseUrl, store, fetch: api.fetch })
      )
    )

    expect(issued).toEqual(["access-2", "access-2"])
    expect(api.calls).toEqual(["POST /api/auth/refresh"])
  })

  // Reproduce: start the clock inside `refresh` in refreshStoredSession; the second process then
  // waits out a refresh of its own. Drop the timeout's signal, and this test times out.
  test("processes waiting together give up together on an API that stopped answering", async () => {
    jest.useFakeTimers()
    let clock = 0
    const now = spyOn(performance, "now").mockImplementation(() => clock)
    const shared = memoryStore(tokens(1, -1_000))
    let turn: Promise<unknown> = Promise.resolve()
    const processStore = (): SixbSessionStore => ({
      ...shared.store,
      exclusive: (work, waitMs) => {
        waits.push(waitMs)
        const mine = turn.then(work)
        turn = mine.catch(() => {})
        return mine
      },
    })
    let refreshes = 0
    const waits: number[] = []
    const silent = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        refreshes += 1
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason))
      })) as typeof globalThis.fetch

    try {
      const failed = Promise.all(
        [processStore(), processStore(), processStore()].map((store) =>
          getSixbSessionAccessToken({ baseUrl, store, fetch: silent }).catch((error) => error)
        )
      )
      for (const reached of [1, 2]) {
        await untilTimerPending()
        expect(refreshes).toBe(reached)
        clock += 20_000
        jest.advanceTimersByTime(20_000)
      }

      for (const error of await failed) {
        expect(error).toMatchObject({ message: expect.stringContaining("took too long") })
      }
      expect(refreshes).toBe(2)
      expect(waits).toEqual([40_000, 40_000, 40_000])
      expect(shared.current()?.refreshToken).toBe("refresh-1")
    } finally {
      now.mockRestore()
    }
  })

  test("keeps tokens saved by a process that takes no turns when its own refresh is refused", async () => {
    let loads = 0
    let cleared = false
    const store: SixbSessionStore = {
      load: () => (loads++ < 2 ? tokens(1, 30_000) : tokens(2, 10 * 60_000)),
      save: () => {},
      clear: () => {
        cleared = true
      },
    }
    const api = fakeApi({ acceptedAccessToken: () => "access-2", ended: true })

    await expect(getSixbSessionAccessToken({ baseUrl, store, fetch: api.fetch })).resolves.toBe(
      "access-2"
    )
    expect(cleared).toBe(false)
  })

  test("keeps using a still-valid token when an early refresh cannot reach the API", async () => {
    const { store } = memoryStore(tokens(1, 30_000))
    const offline = (async () => {
      throw new TypeError("fetch failed")
    }) as unknown as typeof globalThis.fetch

    await expect(getSixbSessionAccessToken({ baseUrl, store, fetch: offline })).resolves.toBe(
      "access-1"
    )
  })

  test("signs out on the server, then clears the store, even when the session already ended", async () => {
    const signedIn = memoryStore(tokens(1, 10 * 60_000))
    const api = fakeApi({ acceptedAccessToken: () => "access-1" })
    await signOutSixbSession({ baseUrl, store: signedIn.store, fetch: api.fetch })
    expect(api.calls).toEqual(["POST /api/auth/sign-out Bearer access-1"])
    expect(signedIn.current()).toBeNull()

    // The server answers 401 for a session it already ended, which is what signing out wanted.
    const ended = memoryStore(tokens(1, 10 * 60_000))
    const revoked = fakeApi({ acceptedAccessToken: () => "revoked" })
    await signOutSixbSession({ baseUrl, store: ended.store, fetch: revoked.fetch })
    expect(ended.current()).toBeNull()
  })
})

class HeaderRecordingWebSocket {
  static instances: HeaderRecordingWebSocket[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor(
    readonly url: string,
    readonly init?: { readonly headers?: Record<string, string> }
  ) {
    HeaderRecordingWebSocket.instances.push(this)
  }

  send(): void {}
  close(): void {}
}

// Each test names the line in src/ that it guards; removing that line fails it.
describe("native sessions over WebSockets", () => {
  let originalWebSocket: typeof WebSocket

  beforeEach(() => {
    originalWebSocket = globalThis.WebSocket
    HeaderRecordingWebSocket.instances = []
    globalThis.WebSocket = HeaderRecordingWebSocket as unknown as typeof WebSocket
  })

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket
  })

  // Guards passing `accessToken` to `openWebSocket` in ws-socket.ts.
  test("opens the socket with the session's refreshed access token", async () => {
    const { store, current } = memoryStore(tokens(1, 30_000))
    const api = fakeApi({ acceptedAccessToken: () => current()?.accessToken ?? "" })
    const client = createSixbClient({ baseUrl, fetch: api.fetch, auth: { kind: "session", store } })

    const socket = createEventSocket({ client, baseUrl, reconnect: false, onEvent: () => {} })
    await waitFor(() => HeaderRecordingWebSocket.instances.length === 1)
    socket.close()

    const [ws] = HeaderRecordingWebSocket.instances
    expect(ws?.url).toBe("wss://api.example.com/ws/events")
    expect(ws?.init?.headers).toEqual({ authorization: "Bearer access-2" })
  })

  // Guards `client: options.client` and the `options.client?.getConfig().baseUrl` default in
  // agent-streams.ts.
  test("connects agent sockets to a separate client's API with its session", async () => {
    const { store, current } = memoryStore(tokens(1, 10 * 60_000))
    const api = fakeApi({ acceptedAccessToken: () => current()?.accessToken ?? "" })
    const client = createSixbClient({ baseUrl, fetch: api.fetch, auth: { kind: "session", store } })

    const run = createAgentRunSocket({ runId: "run_1", client, onEvent: () => {} })
    const activity = createAgentActivitySocket({ client, onActivity: () => {} })
    await waitFor(() => HeaderRecordingWebSocket.instances.length === 2)
    run.close()
    activity.close()

    for (const ws of HeaderRecordingWebSocket.instances) {
      expect(ws.url).toBe("wss://api.example.com/ws/agents")
      expect(ws.init?.headers).toEqual({ authorization: "Bearer access-1" })
    }
  })

  // Guards the `servesSocket` check in ws-socket.ts.
  test("never sends the token to another origin", async () => {
    const { store } = memoryStore(tokens(1, 10 * 60_000))
    const client = createSixbClient({ baseUrl, auth: { kind: "session", store } })

    const socket = createEventSocket({
      client,
      baseUrl: "https://other.example.net",
      reconnect: false,
      onEvent: () => {},
    })
    await waitFor(() => HeaderRecordingWebSocket.instances.length === 1)
    socket.close()

    const [ws] = HeaderRecordingWebSocket.instances
    expect(ws?.url).toBe("wss://other.example.net/ws/events")
    expect(ws?.init).toBeUndefined()
  })

  // Guards the `isReactNative()` branch of `openWebSocket` in ws-socket.ts: without it, React Native
  // receives Bun's options object as its protocols and opens the socket without the token.
  test("hands React Native the token in its third argument", async () => {
    const opened: unknown[][] = []
    globalThis.WebSocket = class extends HeaderRecordingWebSocket {
      constructor(...args: [string, ...unknown[]]) {
        super(args[0])
        opened.push(args)
      }
    } as unknown as typeof WebSocket
    const navigator = Object.getOwnPropertyDescriptor(globalThis, "navigator")
    Object.defineProperty(globalThis, "navigator", {
      value: { product: "ReactNative" },
      configurable: true,
    })

    try {
      const { store } = memoryStore(tokens(1, 10 * 60_000))
      const client = createSixbClient({ baseUrl, auth: { kind: "session", store } })

      const socket = createEventSocket({ client, baseUrl, reconnect: false, onEvent: () => {} })
      await waitFor(() => opened.length === 1)
      socket.close()
    } finally {
      if (navigator) Object.defineProperty(globalThis, "navigator", navigator)
    }

    expect(opened[0]).toEqual([
      "wss://api.example.com/ws/events",
      null,
      { headers: { authorization: "Bearer access-1" } },
    ])
  })

  // Guards the empty-store check in ws-socket.ts.
  test("does not connect without a stored session", async () => {
    const { store } = memoryStore(null)
    const client = createSixbClient({ baseUrl, auth: { kind: "session", store } })
    const states: Array<{ reconnecting: boolean; error: string | null }> = []

    const socket = createEventSocket({
      client,
      reconnectDelayMs: 1,
      onEvent: () => {},
      onStateChange: (state) => states.push(state),
    })
    await waitFor(() => states.some((state) => state.error !== null))
    socket.close()

    expect(HeaderRecordingWebSocket.instances).toHaveLength(0)
    expect(states.at(-1)).toMatchObject({
      reconnecting: false,
      error: expect.stringContaining("No session is stored"),
    })
  })

  // Guards the `SixbSessionEndedError` exclusion from retries in ws-socket.ts.
  test("stops connecting once the session has ended", async () => {
    const { store, current } = memoryStore(tokens(1, 30_000))
    const api = fakeApi({ acceptedAccessToken: () => "", ended: true })
    let ended = 0
    const client = createSixbClient({
      baseUrl,
      fetch: api.fetch,
      auth: { kind: "session", store, onSessionEnded: () => ended++ },
    })
    const states: Array<{ reconnecting: boolean; error: string | null }> = []

    const socket = createEventSocket({
      client,
      baseUrl,
      reconnectDelayMs: 1,
      onEvent: () => {},
      onStateChange: (state) => states.push(state),
    })
    await waitFor(() => states.some((state) => state.error !== null))
    socket.close()

    expect(HeaderRecordingWebSocket.instances).toHaveLength(0)
    expect(states.at(-1)).toMatchObject({
      reconnecting: false,
      error: expect.stringContaining("ended"),
    })
    expect(api.calls.filter((call) => call.startsWith("POST /api/auth/refresh"))).toHaveLength(1)
    expect(current()).toBeNull()
    expect(ended).toBe(1)
  })
})

/** Flush microtasks until the code under test schedules its next timer. */
async function untilTimerPending(): Promise<void> {
  for (let turn = 0; turn < 100 && jest.getTimerCount() === 0; turn++) await Promise.resolve()
  if (jest.getTimerCount() === 0) throw new Error("Expected a pending timer.")
}

async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the socket.")
    await Bun.sleep(1)
  }
}
