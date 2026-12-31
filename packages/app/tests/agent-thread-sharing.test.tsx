import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import { client } from "@sixb/client"
import { getAuthSessionQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react"
import { useLayoutEffect } from "react"
import { MemoryRouter } from "react-router-dom"
import { Composer, PendingMessages } from "../src"
import { AgentChat } from "../src/agent/agent-chat"
import { AgentThreads } from "../src/agent/components/agent-threads"
import { useAgentConversation } from "../src/agent/hooks/use-agent-conversation"
import { installDom } from "./helpers/dom"

const browser = installDom([
  "document",
  "navigator",
  "Node",
  "NodeFilter",
  "Element",
  "HTMLElement",
  "HTMLFormElement",
  "HTMLInputElement",
  "Event",
  "CustomEvent",
  "EventTarget",
  "MouseEvent",
  "KeyboardEvent",
  "FocusEvent",
  "PointerEvent",
  "MutationObserver",
  "ResizeObserver",
  "DOMRect",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
])

const originalConfig = client.getConfig()
// Generated query keys carry the client's base URL, so it is set before any key is built.
client.setConfig({ baseUrl: "https://api.sixb.test" })

/** Sockets the chat opens; a test plays the server by calling their handlers. */
const sockets: FakeSocket[] = []
const previousWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")

class FakeSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  readyState = FakeSocket.CONNECTING
  readonly sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: { readonly data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null

  constructor() {
    sockets.push(this)
  }

  send(message: string): void {
    this.sent.push(message)
  }

  close(): void {
    this.readyState = FakeSocket.CLOSED
  }

  addEventListener(): void {}

  removeEventListener(): void {}
}

// Radix picks its layout effect when it loads, a no-op without a `document`, and its dialogs then
// never mount. This file or another of the run loads it before the window exists, so it is given
// React's own, and its own back after the file.
const radix = Bun.resolveSync("radix-ui", Bun.resolveSync("@sixb/ui/components", import.meta.dir))
const layoutEffect = Bun.resolveSync(
  "@radix-ui/react-use-layout-effect",
  Bun.resolveSync("@radix-ui/react-portal", Bun.resolveSync("@radix-ui/react-dialog", radix))
)
const loaded: typeof import("react").useLayoutEffect = (await import(layoutEffect)).useLayoutEffect
mock.module(layoutEffect, () => ({ useLayoutEffect }))

beforeAll(() => {
  Object.defineProperty(globalThis, "WebSocket", {
    configurable: true,
    writable: true,
    value: FakeSocket,
  })
})

afterEach(async () => {
  // A dialog's focus scope lets go a tick after it unmounts: unmount here, while the window is
  // still there, and let it.
  cleanup()
  await new Promise((resolve) => setTimeout(resolve, 0))
  client.setConfig({ fetch: originalConfig.fetch })
  sockets.length = 0
})

afterAll(() => {
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
  client.setConfig({ baseUrl: originalConfig.baseUrl })
  if (previousWebSocket) Object.defineProperty(globalThis, "WebSocket", previousWebSocket)
  else Reflect.deleteProperty(globalThis, "WebSocket")
})

const alice = { type: "user", id: "usr_alice" } as const
const bob = { type: "user", id: "usr_bob" } as const
const at = "2026-10-21T09:00:00.000Z"

function account(principal: typeof alice | typeof bob, displayName: string) {
  return { id: principal.id, email: `${principal.id}@example.com`, displayName, groupIds: [] }
}

const users = {
  alice: account(alice, "Alice Martin"),
  bob: account(bob, "Bob Durand"),
}

function thread(overrides: Record<string, unknown> = {}) {
  return {
    id: "thr_1",
    projectId: "proj",
    ownerPrincipal: alice,
    owner: { ...alice, displayName: "Alice Martin" },
    participants: [
      { principal: { ...bob, displayName: "Bob Durand" }, addedAt: at, addedBy: alice },
    ],
    title: "Slipped deals",
    status: "active",
    messageCount: 3,
    activeRunId: null,
    createdAt: at,
    updatedAt: at,
    ...overrides,
  }
}

const message = {
  projectId: "proj",
  threadId: "thr_1",
  annotations: [],
  contentVersion: 1,
  createdAt: at,
}

const messages = [
  {
    ...message,
    id: "msg_1",
    runId: null,
    role: "user",
    authorPrincipal: alice,
    seq: 1,
    parts: [{ type: "text", text: "Which deals slipped?" }],
  },
  {
    ...message,
    id: "msg_2",
    runId: "run_1",
    role: "assistant",
    seq: 2,
    parts: [{ type: "text", text: "Three deals slipped." }],
  },
  {
    ...message,
    id: "msg_3",
    runId: null,
    role: "user",
    authorPrincipal: bob,
    seq: 3,
    parts: [{ type: "text", text: "Why did Acme slip?" }],
  },
]

/** What `POST /api/files` answers for a pasted screenshot. */
const screenshotRef = {
  blobId: `sha256-${"a".repeat(64)}`,
  digest: `sha256:${"a".repeat(64)}`,
  sizeBytes: 4,
  fileName: "image.png",
  mediaType: "image/png",
}

function inboxItem(overrides: Record<string, unknown> = {}) {
  return {
    id: "inb_1",
    projectId: "proj",
    threadId: "thr_1",
    messageId: "msg_9",
    seq: 1,
    authorPrincipal: bob,
    mode: "queue",
    parts: [{ type: "text", text: "Add the Halden renewal" }],
    createdAt: at,
    updatedAt: at,
    ...overrides,
  }
}

function run(overrides: Record<string, unknown> = {}) {
  return {
    id: "run_1",
    projectId: "proj",
    kind: "conversation",
    threadId: "thr_1",
    triggerMessageId: "msg_1",
    status: "succeeded",
    attempt: 0,
    streamId: "stream_1",
    requestedBy: alice,
    createdAt: at,
    ...overrides,
  }
}

/** What the API answers; a test changes it between reads. */
interface Scenario {
  thread: Record<string, unknown>
  messages: readonly Record<string, unknown>[]
  runs: readonly Record<string, unknown>[]
  shared: readonly Record<string, unknown>[]
  sharedTotal?: number
  sharedHasMore: boolean
  sharedStatus: number
  ownHasMore: boolean
  threadStatus: number
  messagesStatus?: number
  /** How a posted message is refused, and what the thread looks like once it is. */
  postError: { readonly status: number; readonly code: string }
  afterPost?: () => void
  shareStatus: number
  retryStatus: number
  /** Holds the fork's answer until the test lets it go. */
  forkGate?: Promise<void>
  /** Moving it to the cloud is refused: a turn runs, or waits on approvals. */
  moveRefused?: boolean
  /** Holds a posted message until the test lets it go. */
  postGate?: Promise<void>
  /** The members `GET /api/users` lists; without them the reader may not read the directory. */
  directory?: readonly Record<string, unknown>[]
  /** What waits in the thread's inbox beside the running turn. */
  inbox?: readonly Record<string, unknown>[]
  /** How a change to a waiting message is refused. */
  inboxRefusal?: { readonly status: number; readonly code: string }
}

function api(scenario: Scenario, requests: string[]) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const method = request.method
    const body = method === "GET" ? "" : await request.text()
    requests.push(`${method} ${url.pathname}${url.search}${body ? ` ${body}` : ""}`)

    if (url.pathname === "/api/agent") {
      return Response.json({ name: "Sixb", model: { provider: "test", modelId: "fast" } })
    }
    if (url.pathname === "/api/models") {
      return Response.json({
        language: [],
        audio: { speech: [], transcription: [] },
        capabilities: { run: false },
      })
    }
    if (url.pathname === "/api/users") {
      if (!scenario.directory) return Response.json({ error: "[Sixb] Forbidden." }, { status: 403 })
      const search = (url.searchParams.get("search") ?? "").toLowerCase()
      const status = url.searchParams.get("status")
      const found = scenario.directory.filter(
        (user) =>
          `${user.displayName} ${user.email}`.toLowerCase().includes(search) &&
          (status === null || user.status === status)
      )
      const limit = Number(url.searchParams.get("limit") ?? 50)
      return Response.json({
        users: found.slice(0, limit),
        hasMore: found.length > limit,
        total: found.length,
      })
    }
    if (url.pathname === "/api/artifacts") return Response.json({ artifacts: [] })
    if (url.pathname === "/api/files") return Response.json(screenshotRef, { status: 201 })

    if (url.pathname === "/api/agent-threads" && method === "POST") {
      return Response.json({ thread: thread() }, { status: 201 })
    }
    if (url.pathname === "/api/agent-threads") {
      if (url.searchParams.get("sharedWithMe") !== "true") {
        return Response.json({ threads: [], hasMore: scenario.ownHasMore, total: 0 })
      }
      if (scenario.sharedStatus !== 200) {
        return Response.json({ error: "[Sixb] unavailable" }, { status: scenario.sharedStatus })
      }
      return Response.json({
        threads: scenario.shared,
        hasMore: scenario.sharedHasMore,
        total: scenario.sharedTotal ?? scenario.shared.length,
      })
    }

    if (url.pathname === "/api/agent-threads/thr_1") {
      if (scenario.threadStatus !== 200) {
        return Response.json({ error: "Agent thread not found" }, { status: scenario.threadStatus })
      }
      return Response.json(scenario.thread)
    }

    if (url.pathname === "/api/agent-threads/thr_1/messages" && method === "GET") {
      if (scenario.messagesStatus !== undefined) {
        return Response.json({ error: "[Sixb] unavailable" }, { status: scenario.messagesStatus })
      }
      return Response.json({
        messages: scenario.messages,
        authors: [
          { ...alice, displayName: "Alice Martin" },
          { ...bob, displayName: "Bob Durand" },
        ],
        hasMore: false,
        total: scenario.messages.length,
      })
    }
    if (url.pathname === "/api/agent-threads/thr_1/messages") {
      await scenario.postGate
      scenario.afterPost?.()
      return Response.json(
        { error: "[Sixb] refused", code: scenario.postError.code },
        { status: scenario.postError.status }
      )
    }

    if (url.pathname === "/api/agent-threads/thr_1/inbox") {
      return Response.json({ items: scenario.inbox ?? [] })
    }
    if (url.pathname.startsWith("/api/agent-threads/thr_1/inbox/")) {
      const refusal = scenario.inboxRefusal
      if (!refusal) return Response.json({ item: scenario.inbox?.[0] })
      return Response.json(
        { error: "[Sixb] refused", code: refusal.code },
        { status: refusal.status }
      )
    }

    if (url.pathname === "/api/agent-threads/thr_1/runs") {
      return Response.json({ runs: scenario.runs, hasMore: false, total: scenario.runs.length })
    }
    if (url.pathname.startsWith("/api/agent-threads/thr_1/runs/")) {
      return Response.json(
        { error: "[Sixb] Only whoever asked can retry it.", code: "not_run_requester" },
        { status: scenario.retryStatus }
      )
    }

    if (url.pathname === "/api/agent-threads/thr_1/participants") {
      if (scenario.shareStatus === 400) {
        return Response.json(
          {
            error:
              "[Sixb] Agent thread participant references user 'dana@example.com', which does not exist.",
            code: "invalid_participant",
          },
          { status: 400 }
        )
      }
      if (scenario.shareStatus !== 200) {
        return Response.json({ error: "[Sixb] unavailable" }, { status: scenario.shareStatus })
      }
      return Response.json(thread())
    }
    if (url.pathname.startsWith("/api/agent-threads/thr_1/participants/")) {
      return new Response(null, { status: 204 })
    }
    // The thread moves to the cloud: its turns run there from now on.
    if (url.pathname === "/api/agent-threads/thr_1/computer" && method === "DELETE") {
      if (scenario.moveRefused) {
        return Response.json(
          { error: "[SixbServer] A turn is waiting for your approval.", code: "active_run_exists" },
          { status: 409 }
        )
      }
      const { runsOn: _runsOn, computer: _computer, ...cloud } = scenario.thread
      scenario.thread = { ...cloud, movedAt: "2026-10-21T10:00:00.000Z" }
      return Response.json(scenario.thread)
    }
    // Its owner resumes the sandbox a failed save left: the thread reads ready again.
    if (url.pathname === "/api/agent-threads/thr_1/sandbox/restore") {
      const sandboxState = scenario.thread.sandboxState as Record<string, unknown>
      scenario.thread = { ...scenario.thread, sandboxState: { ...sandboxState, status: "ready" } }
      return Response.json(scenario.thread)
    }
    if (url.pathname === "/api/agent-threads/thr_1/fork") {
      await scenario.forkGate
      return Response.json({ thread: thread({ id: "thr_2", participants: [] }) }, { status: 201 })
    }

    return Response.json({ error: "Not found" }, { status: 404 })
  }
}

/** Plays the API for a reader, as the scenario says; the test renders what reads it. */
function serve(as: "alice" | "bob" | null, scenario: Partial<Scenario>) {
  const state: Scenario = {
    thread: thread(),
    messages,
    runs: [run()],
    shared: [],
    sharedHasMore: false,
    sharedStatus: 200,
    ownHasMore: false,
    threadStatus: 200,
    postError: { status: 409, code: "active_run_exists" },
    shareStatus: 200,
    retryStatus: 403,
    ...scenario,
  }
  const requests: string[] = []
  client.setConfig({
    fetch: Object.assign(api(state, requests), { preconnect: fetch.preconnect }),
  })

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(
    getAuthSessionQueryKey(),
    as
      ? {
          authenticated: true,
          user: users[as],
          session: { id: "ses_1", expiresAt: "2026-12-01T00:00:00.000Z" },
        }
      : { authenticated: false, authEnabled: false }
  )

  return { state, requests, queryClient }
}

function renderChat(as: "alice" | "bob" | null, scenario: Partial<Scenario> = {}) {
  const { state, requests, queryClient } = serve(as, scenario)
  const onNavigateHome = mock(() => {})
  const onNavigateThread = mock((_threadId: string) => {})

  const chat = (threadId: string) => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <AgentChat
          threadId={threadId}
          onNavigateHome={onNavigateHome}
          onNavigateThread={onNavigateThread}
        />
      </MemoryRouter>
    </QueryClientProvider>
  )
  const view = render(chat("thr_1"))

  /** Open another thread, as the route does. */
  const openThread = (threadId: string) => view.rerender(chat(threadId))

  return { view, queryClient, state, requests, onNavigateHome, onNavigateThread, openThread }
}

/** Plays the server on the chat's sockets: they open, and the activity feed subscribes. */
async function subscribeActivity() {
  await act(async () => {
    for (const socket of sockets) socket.onopen?.()
  })

  const activity = sockets.find((socket) =>
    socket.sent.some((message) => message.includes('"subscribe.activity"'))
  )
  if (!activity) throw new Error("The chat opened no activity feed.")

  await act(async () => {
    activity.onmessage?.({ data: JSON.stringify({ type: "subscribed.activity" }) })
  })
  return activity
}

/** What the chat's sockets asked to follow. */
const subscriptions = () => sockets.flatMap((socket) => socket.sent)

function activityEvent(runId: string, status = "queued") {
  return {
    data: JSON.stringify({
      type: "activity",
      event: {
        schemaVersion: 1,
        type: "agent.run.activity",
        projectId: "proj",
        runId,
        threadId: "thr_1",
        status,
        attempt: 0,
        occurredAt: at,
      },
    }),
  }
}

const threadReads = (requests: readonly string[]) =>
  requests.filter((entry) => entry === "GET /api/agent-threads/thr_1").length

/**
 * React DOM was imported before Happy DOM, so it sees typing through its fallback: a keyup in the
 * field that has focus.
 */
function type(field: HTMLElement, value: string) {
  fireEvent.focusIn(field)
  fireEvent.input(field, { target: { value } })
  fireEvent.keyUp(field, { key: value.at(-1) })
}

/** Types an email in the share dialog and presses Enter, which stages it as a chip. */
function stageEmail(dialog: ReturnType<typeof within>, email: string) {
  const field = dialog.getByRole("combobox", { name: "Add people" })
  type(field, email)
  fireEvent.keyDown(field, { key: "Enter" })
}

async function openPeople(view: ReturnType<typeof render>, name: RegExp) {
  fireEvent.click(await view.findByRole("button", { name }))
  return within(await view.findByRole("dialog"))
}

describe("a shared conversation", () => {
  // Removal proof: render every person in PeopleStack; the "+2" then never shows.
  test("the header stacks the first people's avatars, then counts the rest", async () => {
    const people = ["Chloé Petit", "Dana Roy", "Eli Moss", "Farah Ali"].map((name, index) => ({
      principal: { type: "user", id: `usr_${index}`, displayName: name },
      addedAt: at,
      addedBy: alice,
    }))
    const { view } = renderChat("alice", { thread: thread({ participants: people }) })

    const stack = await view.findByRole("button", { name: "5 people in this thread" })
    expect(stack.textContent).toBe("AMCPDR+2")
  })

  test("a thread only its owner reads offers to share it", async () => {
    const { view } = renderChat("alice", { thread: thread({ participants: [] }) })

    expect(await view.findByRole("button", { name: "Share thread" })).toBeDefined()
  })

  // Removal proof: pass continued={false} to every TranscriptMessage.
  test("messages one person sends in a row name them once", async () => {
    const followUp = {
      ...messages[0],
      id: "msg_4",
      seq: 4,
      parts: [{ type: "text", text: "And by how much?" }],
    }
    const { view } = renderChat("bob", {
      messages: [messages[0], followUp, messages[1], messages[2]],
    })

    expect(await view.findByText("And by how much?")).toBeDefined()
    // Alice's two questions in a row share one name.
    expect(view.getAllByText("Alice Martin", { selector: "p" })).toHaveLength(1)
    expect(view.getAllByText("You", { selector: "p" })).toHaveLength(1)
  })

  // Removal proof: drop the reset on assistant messages in continuedUserMessages.
  test("an answer in between names the author again", async () => {
    const afterAnswer = {
      ...messages[0],
      id: "msg_4",
      seq: 4,
      parts: [{ type: "text", text: "And Globex, is it on track?" }],
    }
    const { view } = renderChat("bob", { messages: [messages[0], messages[1], afterAnswer] })

    expect(await view.findByText("And Globex, is it on track?")).toBeDefined()
    expect(view.getAllByText("Alice Martin", { selector: "p" })).toHaveLength(2)
  })

  // Removal proof: return null from useConversationAuthors; neither name then shows.
  test("names each message's author, and the reader's own messages read You", async () => {
    const { view } = renderChat("bob")

    expect(await view.findByText("Why did Acme slip?")).toBeDefined()
    expect(view.getByText("Alice Martin")).toBeDefined()
    expect(view.getByText("You")).toBeDefined()
    expect(view.getByText("Alice Martin's thread")).toBeDefined()
  })

  test("a conversation only its owner reads still names who wrote in it, as a copy does", async () => {
    const { view } = renderChat("alice", { thread: thread({ participants: [] }) })

    expect(await view.findByText("Three deals slipped.")).toBeDefined()
    // Bob wrote msg_3, so the page has two authors and still names them.
    expect(view.getByText("Bob Durand")).toBeDefined()
    expect(view.queryByText("Alice Martin's thread")).toBeNull()
  })
})

describe("sharing", () => {
  // Removal proof: make AddPeople's region always ready; the warning then shows before anyone.
  test("the owner stages an email, sees the warning, then shares and is told so", async () => {
    const { view, requests } = renderChat("alice", { thread: thread({ participants: [] }) })
    const dialog = await openPeople(view, /^Share thread$/)

    expect(dialog.queryByRole("note")).toBeNull()
    expect(dialog.queryByRole("button", { name: /^Share with/ })).toBeNull()

    stageEmail(dialog, "bob@example.com")

    const staged = within(dialog.getByRole("list", { name: "People to add" }))
    expect(staged.getByText("bob@example.com")).toBeDefined()
    expect(dialog.getByRole("note").textContent).toBe(
      "They'll see the whole thread, now and later, including data the agent read with your access that they may not normally see."
    )
    expect(requests.some((entry) => entry.startsWith("POST"))).toBe(false)

    fireEvent.click(dialog.getByRole("button", { name: "Share with 1 person" }))

    await waitFor(() =>
      expect(requests).toContain(
        'POST /api/agent-threads/thr_1/participants {"users":[{"email":"bob@example.com"}]}'
      )
    )
    expect(await view.findByText("Shared with Bob Durand")).toBeDefined()
  })

  // Removal proof: stage every entry in ParticipantInput.commit, valid or not.
  test("a malformed email is caught before it is staged", async () => {
    const { view, requests } = renderChat("alice", { thread: thread({ participants: [] }) })
    const dialog = await openPeople(view, /^Share thread$/)

    stageEmail(dialog, "dana@")

    expect(dialog.getByText("Enter an email address, such as colleague@example.com.")).toBeDefined()
    expect(dialog.queryByRole("list", { name: "People to add" })).toBeNull()
    expect(dialog.queryByRole("note")).toBeNull()
    expect(requests.some((entry) => entry.startsWith("POST"))).toBe(false)
  })

  test("several emails stage at once, and the button counts them", async () => {
    const { view } = renderChat("alice", { thread: thread({ participants: [] }) })
    const dialog = await openPeople(view, /^Share thread$/)

    stageEmail(dialog, "bob@example.com, chloe@example.com")

    expect(dialog.getByRole("button", { name: "Share with 2 people" })).toBeDefined()
  })

  // Removal proof: drop the directory search from usePeopleSuggestions, `exclude` from it, or the
  // status it asks for: people who have not signed in then fill the page, and hide the colleague.
  test("with the member directory, a name finds a colleague, who is added by id", async () => {
    const chloe = { id: "usr_chloe", email: "chloe.petit@example.com", displayName: "Chloe Petit" }
    const { view, requests } = renderChat("alice", {
      thread: thread({ participants: [] }),
      directory: [
        ...Array.from({ length: 6 }, (_, index) => ({
          id: `usr_pending_${index}`,
          email: `chloe.${index}@example.com`,
          displayName: `Chloe Pending ${index}`,
          status: "pending",
        })),
        { ...users.alice, status: "active" },
        { ...chloe, status: "active" },
      ],
    })
    const dialog = await openPeople(view, /^Share thread$/)
    const field = dialog.getByRole("combobox", { name: "Add people" })
    await waitFor(() =>
      expect(field.getAttribute("placeholder")).toBe("Add people by name or email")
    )

    // "a" matches both: the colleague shows, and the reader is never offered to themselves.
    type(field, "a")
    const option = await dialog.findByRole("option", { name: /Chloe Petit/ })
    expect(option.textContent).toContain("chloe.petit@example.com")
    expect(dialog.queryByRole("option", { name: /Alice Martin/ })).toBeNull()

    type(field, "chlo")
    await waitFor(() => expect(dialog.getAllByRole("option")).toHaveLength(1))
    fireEvent.keyDown(field, { key: "Enter" })

    const staged = within(dialog.getByRole("list", { name: "People to add" }))
    expect(staged.getByText("Chloe Petit")).toBeDefined()
    fireEvent.click(dialog.getByRole("button", { name: "Share with 1 person" }))
    await waitFor(() =>
      expect(requests).toContain(
        'POST /api/agent-threads/thr_1/participants {"users":[{"type":"user","id":"usr_chloe"}]}'
      )
    )
  })

  // Removal proof: drop `known` from usePeopleSuggestions; nothing is offered without the directory.
  test("without it, the people the reader works with are offered, and an email still adds", async () => {
    const fromBob = thread({
      id: "thr_9",
      ownerPrincipal: bob,
      owner: { ...bob, displayName: "Bob Durand" },
      participants: [
        { principal: { ...alice, displayName: "Alice Martin" }, addedAt: at, addedBy: bob },
      ],
    })
    const { view } = renderChat("alice", {
      thread: thread({ participants: [] }),
      shared: [fromBob],
    })
    const dialog = await openPeople(view, /^Share thread$/)
    const field = dialog.getByRole("combobox", { name: "Add people" })

    fireEvent.focusIn(field)
    expect(await dialog.findByRole("option", { name: /Bob Durand/ })).toBeDefined()
    expect(dialog.queryByRole("option", { name: /Alice Martin/ })).toBeNull()
    expect(field.getAttribute("placeholder")).toBe("Add people by email")

    type(field, "chloe@example.com")
    expect(await dialog.findByRole("option", { name: "Add chloe@example.com" })).toBeDefined()
  })

  // Removal proof: return "failed" for every error from shareFailure; the line then reads generic.
  test("an email no active member has is refused in our words, never the server's", async () => {
    const { view } = renderChat("alice", { shareStatus: 400 })
    const dialog = await openPeople(view, /^2 people in this thread$/)

    stageEmail(dialog, "dana@example.com")
    fireEvent.click(dialog.getByRole("button", { name: "Share with 1 person" }))

    expect(
      await dialog.findByText(
        "Couldn't add them: each must be an active member other than you, up to 50 people."
      )
    ).toBeDefined()
    expect(dialog.queryByText(/dana@example\.com', which does not exist/)).toBeNull()
  })

  test("anything else that stops a share says so plainly", async () => {
    const { view } = renderChat("alice", { shareStatus: 500 })
    const dialog = await openPeople(view, /^2 people in this thread$/)

    stageEmail(dialog, "dana@example.com")
    fireEvent.click(dialog.getByRole("button", { name: "Share with 1 person" }))

    expect(await dialog.findByText("Couldn't share this thread.")).toBeDefined()
  })

  // Removal proof: render ParticipantActions for the owner too in ThreadPeople.
  test("the owner's dialog is about people: no copy to make there", async () => {
    const { view } = renderChat("alice")
    const dialog = await openPeople(view, /^2 people in this thread$/)

    expect(dialog.getByText("Bob Durand")).toBeDefined()
    expect(dialog.queryByRole("button", { name: /^Continue in/ })).toBeNull()
    expect(dialog.queryByRole("button", { name: "Leave thread" })).toBeNull()
  })

  test("the owner removes a participant", async () => {
    const { view, requests } = renderChat("alice")
    const dialog = await openPeople(view, /^2 people in this thread$/)

    fireEvent.click(dialog.getByRole("button", { name: "Remove Bob Durand" }))

    await waitFor(() =>
      expect(requests).toContain("DELETE /api/agent-threads/thr_1/participants/usr_bob")
    )
    expect(await view.findByText("Removed Bob Durand")).toBeDefined()
  })

  // Removal proof: show AddPeople for every reader; the email field then shows for Bob.
  test("a participant sees who takes part, adds or removes nobody, and leaves", async () => {
    const { view, requests, onNavigateHome } = renderChat("bob")
    const dialog = await openPeople(view, /^2 people in this thread$/)

    expect(dialog.getByText("Alice Martin")).toBeDefined()
    expect(dialog.getByText("Owner")).toBeDefined()
    expect(dialog.queryByRole("combobox")).toBeNull()
    expect(dialog.queryByRole("button", { name: /^Remove / })).toBeNull()

    fireEvent.click(dialog.getByRole("button", { name: "Leave thread" }))
    const confirm = within(await view.findByRole("alertdialog"))
    fireEvent.click(confirm.getByRole("button", { name: "Leave thread" }))

    await waitFor(() => expect(onNavigateHome).toHaveBeenCalled())
    expect(requests).toContain("DELETE /api/agent-threads/thr_1/participants/usr_bob")
    expect(await view.findByText("You left the thread")).toBeDefined()
  })

  test("a participant continues in a conversation of their own, then lands in it", async () => {
    const { view, requests, onNavigateThread } = renderChat("bob")

    fireEvent.click(await view.findByRole("button", { name: "Continue in my own thread" }))

    await waitFor(() => expect(onNavigateThread).toHaveBeenCalledWith("thr_2"))
    expect(requests).toContain("POST /api/agent-threads/thr_1/fork")
    expect(await view.findByText("Copied to your threads")).toBeDefined()
  })

  // Removal proof: call onForked without checking the current thread in useThreadSharing.fork.
  test("a copy that finishes after the reader moved on does not pull them back", async () => {
    let release = () => {}
    const forkGate = new Promise<void>((resolve) => {
      release = resolve
    })
    const { view, requests, onNavigateThread, openThread } = renderChat("bob", { forkGate })

    fireEvent.click(await view.findByRole("button", { name: "Continue in my own thread" }))
    await waitFor(() => expect(requests).toContain("POST /api/agent-threads/thr_1/fork"))

    openThread("thr_9")
    await act(async () => release())

    await waitFor(() =>
      expect(requests.filter((entry) => entry.startsWith("GET /api/agent-threads?")).length).toBe(4)
    )
    expect(onNavigateThread).not.toHaveBeenCalled()
  })

  // Guard proof: drop `readOnly` from AgentChat's ConversationPanel; Bob gets a composer whose every
  // message the API refuses, since the turns run on Alice's computer as her.
  test("a participant follows a conversation on its owner's computer, with no composer", async () => {
    const { view } = renderChat("bob", { thread: thread({ runsOn: "computer" }) })

    expect(
      await view.findByText("Runs on Alice Martin's computer: you can follow it here")
    ).toBeDefined()
    expect(view.queryByRole("textbox", { name: "Message" })).toBeNull()
    expect(view.getByRole("button", { name: "Continue in my own thread" })).toBeDefined()

    // Its owner still writes in it from the app.
    view.unmount()
    const owner = renderChat("alice", { thread: thread({ runsOn: "computer" }) })
    expect(await owner.view.findByRole("textbox", { name: "Message" })).toBeDefined()
    expect(owner.view.queryByText(/you can follow it here/)).toBeNull()
  })

  // Guard proof: drop the owner check from useAgentConversation's `computer`; a participant reads
  // where on Alice's disk her conversation works. The API keeps it from them too.
  test("a participant reads nothing of where on its owner's computer it runs", async () => {
    const computer = { id: "cmp_laptop", name: "Alice's MacBook Pro", folder: "/Users/alice/q3" }
    const { view } = renderChat("bob", {
      thread: thread({ runsOn: "computer", computer: { ...computer, online: false } }),
    })
    await view.findByText("Runs on Alice Martin's computer: you can follow it here")
    expect(view.queryByText("Alice's MacBook Pro")).toBeNull()
    expect(view.queryByText(/sixb is (open|closed) there/)).toBeNull()
    expect(view.queryByRole("button", { name: "Continue in the cloud" })).toBeNull()
  })

  // Removal proof: render ThreadPeople for any current thread in AgentChat.
  test("nobody shares or leaves without a signed-in user", async () => {
    const { view } = renderChat(null)

    expect(await view.findByText("Why did Acme slip?")).toBeDefined()
    expect(view.queryByRole("button", { name: /in this thread$|^Share thread$/ })).toBeNull()
    expect(view.queryByText("Continue in my own thread")).toBeNull()
  })
})

describe("a conversation on its owner's computer", () => {
  const laptop = { id: "cmp_laptop", name: "Alice's MacBook Pro", folder: "/Users/alice/q3" }

  test("shows its owner the computer and folder it runs in, and that it's connected", async () => {
    const { view } = renderChat("alice", {
      thread: thread({ runsOn: "computer", computer: { ...laptop, online: true } }),
    })

    expect(await view.findByText("Alice's MacBook Pro")).toBeDefined()
    expect(view.getByText("q3")).toBeDefined()
    expect(
      view.getByRole("button", { name: /^Runs in q3 on Alice's MacBook Pro, available\./ })
    ).toBeDefined()
    expect(view.queryByRole("button", { name: "Continue in the cloud" })).toBeNull()
    expect(await view.findByRole("textbox", { name: "Message" })).toBeDefined()
  })

  // Guard proof: render shownFolder in ComputerFolderName; the header writes a path, which reads as
  // a command line to someone who never used one, and crowds out the computer's name.
  test("names the folder in the header, and gives its path in the tooltip", async () => {
    const folder = "/Users/alice/work/q3"
    const { view } = renderChat("alice", {
      thread: thread({ runsOn: "computer", computer: { ...laptop, folder, online: true } }),
    })

    const name = await view.findByText("Alice's MacBook Pro")
    expect(view.getByText("q3")).toBeDefined()
    expect(name.parentElement?.getAttribute("title")).toBe("Alice's MacBook Pro · ~/work/q3")
    expect(await view.findByRole("textbox", { name: "Message" })).toBeDefined()
  })

  // Guard proof: anchor the marker to the last saved message in useAgentConversation; a hidden one,
  // such as a resumed turn's approval outcomes, leaves the conversation without it.
  test("marks the move after the last message it shows, hidden ones aside", async () => {
    const { view } = renderChat("alice", {
      thread: thread({ movedAt: "2099-01-01T00:00:00.000Z" }),
      // Its last turn ran on the computer.
      runs: [run({ runsOn: "computer" })],
      messages: [
        ...messages,
        {
          ...messages[0],
          id: "msg_hidden",
          seq: 3,
          parts: [
            {
              type: "approval-outcome",
              approvalId: "apr_1",
              status: "denied",
              call: { kind: "action", actionId: "pay", subject: { kind: "none" } },
            },
          ],
        },
      ],
    })

    expect(
      await view.findByText("Moved to the cloud. The computer's files stay behind.")
    ).toBeDefined()
  })

  // Guard proof: show moveFailed for every error in ComputerOfflineNotice; the owner is told to
  // try again, which can't work until the turn is answered or stopped.
  test("says what to do when a turn keeps it from moving", async () => {
    const { view } = renderChat("alice", {
      thread: thread({ runsOn: "computer", computer: { ...laptop, online: false } }),
      moveRefused: true,
    })
    // Nothing waits: it moves at once, and the server refuses.
    fireEvent.click(await view.findByRole("button", { name: "Continue in the cloud" }))

    expect(
      await view.findByText(
        "A reply is in progress or waiting for approval. Stop it or answer the request, then try again."
      )
    ).toBeDefined()
    expect(view.queryByText("Could not move it to the cloud. Try again.")).toBeNull()
  })

  // Guard proof: drop onThreadMoved from useAgentConversation; a second tab keeps the badge and the
  // notice of a place the conversation left.
  test("follows a move made elsewhere", async () => {
    const { view, state } = renderChat("alice", {
      thread: thread({ runsOn: "computer", computer: { ...laptop, online: true } }),
    })
    expect(await view.findByText("Alice's MacBook Pro")).toBeDefined()
    const activity = await subscribeActivity()

    const { runsOn: _runsOn, computer: _computer, ...cloud } = state.thread
    state.thread = { ...cloud, movedAt: "2026-10-21T10:00:00.000Z" }
    await act(async () => {
      activity.onmessage?.({
        data: JSON.stringify({
          type: "activity",
          event: {
            schemaVersion: 1,
            type: "agent.thread.moved",
            projectId: "p",
            ownerPrincipal: { type: "user", id: "alice" },
            threadId: "thr_1",
            occurredAt: "2026-10-21T10:00:00.000Z",
          },
        }),
      })
    })

    // Not toBeNull on the element: printing a DOM node for each failed try outlasts the test.
    await waitFor(() => expect(view.queryByText("Alice's MacBook Pro") === null).toBe(true))
  })

  // Guard proofs: render the composer only while the reader can write, in ConversationPanel (Bob's
  // draft goes when Alice moves the conversation to her computer, and isn't there when it's back);
  // drop `readOnly` from the hidden composer's `disabled` (a file Bob drops on the page meanwhile
  // uploads unseen, to wait in his draft).
  test("keeps a participant's draft while its owner moves it to her computer and back", async () => {
    const { view, state, requests } = renderChat("bob")
    const composer = (await view.findByRole("textbox", { name: "Message" })) as HTMLTextAreaElement
    type(composer, "Can we split Acme by region?")
    const activity = await subscribeActivity()

    // A file dropped on the conversation, where the composer listens for it even while hidden.
    const drop = (name: string) => {
      const event = new Event("drop", { bubbles: true, cancelable: true })
      const file = new File(["%PDF"], name, { type: "application/pdf" })
      Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [file] } })
      act(() => {
        view.getByText("Why did Acme slip?").dispatchEvent(event)
      })
    }
    const uploads = () => requests.filter((entry) => entry.startsWith("POST /api/files")).length
    drop("acme-by-region.pdf")
    await waitFor(() => expect(uploads()).toBe(1))

    const moved = async (to: Record<string, unknown>) => {
      state.thread = { ...state.thread, ...to, movedAt: "2026-10-21T10:00:00.000Z" }
      await act(async () => {
        activity.onmessage?.({
          data: JSON.stringify({
            type: "activity",
            event: {
              schemaVersion: 1,
              type: "agent.thread.moved",
              projectId: "p",
              ownerPrincipal: { type: "user", id: "alice" },
              threadId: "thr_1",
              occurredAt: "2026-10-21T10:00:00.000Z",
            },
          }),
        })
      })
    }

    await moved({ runsOn: "computer" })
    expect(
      await view.findByText("Runs on Alice Martin's computer: you can follow it here")
    ).toBeDefined()
    drop("unseen.pdf")

    const { runsOn: _runsOn, ...cloud } = state.thread
    state.thread = cloud
    await moved({})
    await waitFor(() => expect(view.queryByText(/you can follow it here/) === null).toBe(true))
    const back = view.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement
    expect(back.value).toBe("Can we split Acme by region?")
    // By now the file dropped while it only followed would have gone, as the first one did.
    expect(uploads()).toBe(1)
  })

  // Guard proof: pass `waiting: true` to ComputerOfflineNotice whatever the turns; the owner looks
  // for a message that never waited.
  test("offline with nothing waiting, it says how to go on, not that a message waits", async () => {
    const { view } = renderChat("alice", {
      thread: thread({ runsOn: "computer", computer: { ...laptop, online: false } }),
    })

    expect(
      await view.findByText(
        "q3 isn't available on Alice's MacBook Pro right now. Open Sixb there to continue, or continue in the cloud."
      )
    ).toBeDefined()
    expect(view.queryByText(/Your message is waiting/)).toBeNull()
  })

  // Guard proof: drop the DELETE from useThreadPlace's runInCloud, or `computerOffline` from the
  // notice; the turn waits for a computer nobody opens, and the owner has no way on.
  test("offline, its turn waits for the computer, or the whole conversation moves to the cloud", async () => {
    const queued = run({
      id: "run_2",
      status: "queued",
      triggerMessageId: "msg_3",
      runsOn: "computer",
    })
    const { view, requests } = renderChat("alice", {
      thread: thread({
        runsOn: "computer",
        computer: { ...laptop, online: false },
        activeRunId: "run_2",
      }),
      runs: [run(), queued],
    })

    expect(
      await view.findByText(
        "Your message is waiting for q3 on Alice's MacBook Pro. Open Sixb there, or continue in the cloud."
      )
    ).toBeDefined()
    expect(await view.findByText("Waiting for q3 on Alice's MacBook Pro…")).toBeDefined()

    // A message waits: it asks first, as the message would run apart from the folder's files.
    fireEvent.click(view.getByRole("button", { name: "Continue in the cloud" }))
    const dialog = within(await view.findByRole("alertdialog"))
    expect(dialog.getByText("Run your waiting message in the cloud?")).toBeDefined()
    fireEvent.click(dialog.getByRole("button", { name: "Run in the cloud" }))

    // No turn ran on the computer: back where its last turn ran, it marks no move.
    await waitFor(() => expect(requests).toContain("DELETE /api/agent-threads/thr_1/computer"))
    await waitFor(() =>
      expect(view.queryByRole("button", { name: "Continue in the cloud" }) === null).toBe(true)
    )
    expect(view.queryByText("Alice's MacBook Pro")).toBeNull()
    expect(view.queryByText("Waiting for q3 on Alice's MacBook Pro…")).toBeNull()
  })
})

describe("who acts on a turn", () => {
  // Removal proof: disable the composer on every running turn in useAgentConversation; the field
  // is disabled.
  test("while someone else's answer streams, the reader's message queues for their own turn", async () => {
    const { view, requests } = renderChat("bob", {
      thread: thread({ activeRunId: "run_2" }),
      runs: [run({ id: "run_2", status: "running", triggerMessageId: "msg_3" })],
    })

    expect(await view.findByText(/Alice Martin is getting an answer/)).toBeDefined()
    const composer = view.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement
    expect(composer.disabled).toBe(false)

    type(composer, "And Globex?")
    await act(async () => {
      fireEvent.keyDown(composer, { key: "Enter" })
    })
    // A turn someone else asked for takes no steer: the message waits for their own turn.
    const body = await posted(requests, "POST /api/agent-threads/thr_1/messages")
    expect(body).toMatchObject({ text: "And Globex?", delivery: "queue" })
  })

  // Removal proof: disable the composer again while the reader's own answer runs.
  test("while their own answer streams, the reader writes the next message and can send it", async () => {
    const { view } = renderChat("alice", {
      thread: thread({ activeRunId: "run_2" }),
      runs: [
        run({ id: "run_2", status: "running", triggerMessageId: "msg_3", requestedBy: alice }),
      ],
    })

    expect(await view.findByRole("button", { name: "Stop generating" })).toBeDefined()
    const composer = view.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement
    expect(composer.disabled).toBe(false)

    type(composer, "And Globex?")
    expect(composer.value).toBe("And Globex?")
    // A draft turns Stop back into Send, which steers the answer in flight.
    expect(view.getByRole("button", { name: "Send message" })).toBeDefined()
    expect(view.queryByRole("button", { name: "Stop generating" })).toBeNull()
  })

  // Removal proof: pass stop unconditionally as composerProps.onStop in useAgentConversation.
  test("a participant cannot stop someone else's answer, but stops their own", async () => {
    const running = (requestedBy: typeof alice | typeof bob) => ({
      thread: thread({ activeRunId: "run_2" }),
      runs: [run({ id: "run_2", status: "running", triggerMessageId: "msg_3", requestedBy })],
    })

    const others = renderChat("bob", running(alice))
    expect(await others.view.findByText("Why did Acme slip?")).toBeDefined()
    expect(others.view.queryByRole("button", { name: "Stop generating" })).toBeNull()
    others.view.unmount()

    const own = renderChat("bob", running(bob))
    expect(await own.view.findByRole("button", { name: "Stop generating" })).toBeDefined()
    own.view.unmount()

    const owner = renderChat("alice", running(bob))
    expect(await owner.view.findByRole("button", { name: "Stop generating" })).toBeDefined()
  })

  // Removal proof: drop the canRetry check from transcriptProps.onRetry in useAgentConversation.
  test("only whoever asked for a failed turn retries it", async () => {
    const failed = { runs: [run({ id: "run_2", status: "failed", requestedBy: alice })] }

    const participant = renderChat("bob", failed)
    expect(await participant.view.findByText("I couldn’t get a response started.")).toBeDefined()
    expect(participant.view.queryByRole("button", { name: /Retry|Try again/ })).toBeNull()
    participant.view.unmount()

    const requester = renderChat("alice", failed)
    expect(await requester.view.findByRole("button", { name: /Retry|Try again/ })).toBeDefined()
  })

  // Removal proof: drop the retry mutation's onError in useAgentConversation.
  test("a refused retry says so", async () => {
    const { view } = renderChat("alice", {
      runs: [run({ id: "run_2", status: "failed", requestedBy: alice })],
    })

    fireEvent.click(await view.findByRole("button", { name: /Retry|Try again/ }))

    expect(await view.findByText("Couldn't retry this answer. Try again.")).toBeDefined()
  })

  // Removal proof: let canRetryRun accept a run without requestedBy.
  test("a turn nobody asked for is retried by no signed-in reader", async () => {
    const { view } = renderChat("alice", {
      runs: [run({ id: "run_2", status: "failed", requestedBy: undefined })],
    })

    expect(await view.findByText("I couldn’t get a response started.")).toBeDefined()
    expect(view.queryByRole("button", { name: /Retry|Try again/ })).toBeNull()
  })

  // Removal proof: set sandboxRecoveryProps.canRecreate to true in useAgentConversation.
  test("only the owner starts a stuck conversation with a fresh sandbox", async () => {
    const stuck = {
      thread: thread({ sandboxState: { name: "sbx_1", status: "blocked", initialized: true } }),
    }

    const participant = renderChat("bob", stuck)
    expect(
      await participant.view.findByText(
        "Only Alice Martin can choose how this conversation goes on."
      )
    ).toBeDefined()
    expect(
      participant.view.queryByRole("button", { name: "Start over without the files" })
    ).toBeNull()
    participant.view.unmount()

    const owner = renderChat("alice", stuck)
    expect(
      await owner.view.findByRole("button", { name: "Start over without the files" })
    ).toBeDefined()
  })

  // Removal proof: drop setResumedThreadId from recoverSandbox in useAgentConversation; the
  // sandbox is resumed, and the turn waits for another message.
  test("resuming a stuck sandbox runs its cut-short turn again", async () => {
    const { view, requests } = renderChat("alice", {
      thread: thread({ sandboxState: { name: "sbx_1", status: "blocked", initialized: true } }),
      runs: [run({ id: "run_2", status: "failed", requestedBy: alice })],
    })

    fireEvent.click(await view.findByRole("button", { name: "Pick up where it left off" }))

    await waitFor(() =>
      expect(requests).toContain("POST /api/agent-threads/thr_1/runs/run_2/retry")
    )
    expect(requests.indexOf("POST /api/agent-threads/thr_1/runs/run_2/retry")).toBeGreaterThan(
      requests.findIndex((entry) =>
        entry.startsWith("POST /api/agent-threads/thr_1/sandbox/restore")
      )
    )
  })

  // Removal proof: return "send" for every 409 from sendFailure; the generic line shows instead.
  test("a message sent while someone else's answer streams says so", async () => {
    const answering = run({ id: "run_2", status: "running", triggerMessageId: "msg_3" })
    const { view, state } = renderChat("bob", {
      // The thread turns out busy with Alice's answer once it is read again.
      afterPost: () => {
        state.thread = thread({ activeRunId: "run_2" })
        state.runs = [answering]
      },
    })

    type(await view.findByRole("textbox"), "And Globex?")
    fireEvent.click(view.getByRole("button", { name: "Send message" }))

    expect(
      await view.findByText(
        "Someone else's message is being answered. Send yours when it finishes."
      )
    ).toBeDefined()
  })

  test("a busy thread whose answer the reader cannot place says only that", async () => {
    const { view } = renderChat("bob")

    type(await view.findByRole("textbox"), "And Globex?")
    fireEvent.click(view.getByRole("button", { name: "Send message" }))

    expect(
      await view.findByText("An answer is already in progress. Send yours when it finishes.")
    ).toBeDefined()
  })

  test("a thread whose sandbox needs recovery refuses a message with that reason", async () => {
    const { view } = renderChat("bob", {
      postError: { status: 409, code: "sandbox_execution_unavailable" },
    })

    type(await view.findByRole("textbox"), "And Globex?")
    fireEvent.click(view.getByRole("button", { name: "Send message" }))

    expect(
      await view.findByText("Choose how the agent goes on before sending another message.")
    ).toBeDefined()
  })

  // Removal proof: drop `steerable` from the PendingMessages that ConversationPanel renders; Bob's
  // waiting message offers to steer Alice's answer and to send now, which the server refuses.
  test("in someone else's answer, the reader's waiting message can only be withdrawn", async () => {
    const { view } = renderChat("bob", {
      thread: thread({ activeRunId: "run_2" }),
      runs: [
        run({ id: "run_2", status: "running", triggerMessageId: "msg_3", requestedBy: alice }),
      ],
      inbox: [inboxItem({ authorPrincipal: bob, mode: "queue" })],
    })

    expect(await view.findByRole("button", { name: "Withdraw this message" })).toBeDefined()
    expect(view.queryByRole("button", { name: "Add to this answer" })).toBeNull()
    expect(view.queryByRole("button", { name: "Stop this answer and send now" })).toBeNull()
  })

  // Removal proof: compare the author with the signed-in user alone in PendingMessages' `mine`;
  // with sign-in off no line is the reader's, and a waiting message offers nothing.
  test("without sign-in, a waiting message is the reader's to move or take back", async () => {
    const { view } = renderChat(null, {
      thread: thread({ activeRunId: "run_2" }),
      runs: [
        run({ id: "run_2", status: "running", triggerMessageId: "msg_3", requestedBy: undefined }),
      ],
      inbox: [inboxItem({ authorPrincipal: { type: "system", id: "system" }, mode: "steer" })],
    })

    expect(await view.findByRole("button", { name: "Withdraw this message" })).toBeDefined()
    expect(view.getByRole("button", { name: "Stop this answer and send now" })).toBeDefined()
  })

  // Removal proof: drop the queue action from PendingMessage; a steer cannot be put off until the
  // answer ends, and by touch, where nothing hovers, the menu offers nothing but icons' meanings.
  test("by touch, a waiting message's menu names where it goes and moves it after the answer", async () => {
    const { view, requests } = renderChat("alice", {
      thread: thread({ activeRunId: "run_2" }),
      runs: [
        run({ id: "run_2", status: "running", triggerMessageId: "msg_3", requestedBy: alice }),
      ],
      inbox: [inboxItem({ authorPrincipal: alice, mode: "steer" })],
    })

    const menu = await view.findByRole("button", { name: "Change this message" })
    fireEvent.pointerDown(menu, { button: 0, ctrlKey: false })
    const sheet = within(await view.findByRole("menu"))
    expect(sheet.getByText("Adds to this answer")).toBeDefined()
    fireEvent.click(sheet.getByRole("menuitem", { name: "Send once this answer ends" }))

    const body = await posted(requests, "PATCH /api/agent-threads/thr_1/inbox/inb_1")
    expect(body).toEqual({ delivery: "queue" })
  })

  // Removal proof: return early again in useAgentConversation's send on `auto` while a turn runs;
  // the wrapper written before the composer said where a message goes loses it, its draft cleared.
  test("a chat of its own shows what waits, and a send that leaves out where still goes", async () => {
    const { requests, queryClient } = serve("alice", {
      thread: thread({ activeRunId: "run_2" }),
      runs: [
        run({ id: "run_2", status: "running", triggerMessageId: "msg_3", requestedBy: alice }),
      ],
      inbox: [inboxItem({ authorPrincipal: alice, mode: "queue" })],
    })
    const view = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <OwnChat />
        </MemoryRouter>
      </QueryClientProvider>
    )

    expect(await view.findByText("Add the Halden renewal")).toBeDefined()
    expect(await view.findByRole("button", { name: "Stop generating" })).toBeDefined()
    const composer = view.getByRole("textbox", { name: "Message" })
    type(composer, "And Globex?")
    await act(async () => {
      fireEvent.keyDown(composer, { key: "Enter" })
    })

    const body = await posted(requests, "POST /api/agent-threads/thr_1/messages")
    expect(body).toMatchObject({ text: "And Globex?", delivery: "steer" })
  })

  // Removal proof: drop `onError` from the tray's mutations; the click changes nothing and the tray
  // says nothing.
  test("a change the server refuses says why nothing changed", async () => {
    const { view } = renderChat("alice", {
      thread: thread({ activeRunId: "run_2" }),
      runs: [
        run({ id: "run_2", status: "running", triggerMessageId: "msg_3", requestedBy: alice }),
      ],
      inbox: [inboxItem({ authorPrincipal: alice, mode: "queue" })],
      inboxRefusal: { status: 403, code: "not_run_requester" },
    })

    fireEvent.click(await view.findByRole("button", { name: "Stop this answer and send now" }))

    expect((await view.findByRole("alert")).textContent).toBe(
      "Only the person who asked for this answer can change or stop it. Yours goes after it."
    )
  })
})

describe("a message of files alone", () => {
  // Removal proof: send `text` unconditionally in messageBody; the API refuses an empty one.
  test("a pasted screenshot goes out alone, without text", async () => {
    const { view, requests } = renderChat("alice")

    await pasteScreenshotAndSend(view)

    const body = await posted(requests, "POST /api/agent-threads/thr_1/messages")
    expect(body).not.toHaveProperty("text")
    expect(body.attachments).toEqual([screenshotRef])
  })

  // Removal proof: title the thread from the text alone; it stays untitled.
  test("a new conversation started with a screenshot is titled after it", async () => {
    const { requests, queryClient } = serve("alice", {})
    const view = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentChat threadId={null} onNavigateHome={() => {}} onNavigateThread={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>
    )

    await pasteScreenshotAndSend(view)

    expect(await posted(requests, "POST /api/agent-threads")).toEqual({ title: "image.png" })
  })
})

/** Pastes a screenshot in the composer, waits for its upload, and sends it alone. */
async function pasteScreenshotAndSend(view: ReturnType<typeof render>) {
  const composer = await view.findByRole("textbox", { name: "Message" })
  const file = new File([new Uint8Array([137, 80, 78, 71])], "image.png", { type: "image/png" })

  fireEvent.paste(composer, { clipboardData: { files: [file], items: [], getData: () => "" } })
  const send = view.getByRole("button", { name: "Send message" }) as HTMLButtonElement
  await waitFor(() => expect(send.disabled).toBe(false))
  fireEvent.click(send)
}

/** The JSON body of the first request to `route`, once it is made. */
async function posted(
  requests: readonly string[],
  route: string
): Promise<Record<string, unknown>> {
  const sent = () => requests.find((entry) => entry.startsWith(`${route} {`))
  await waitFor(() => expect(sent()).toBeDefined())
  return JSON.parse(sent()!.slice(route.length + 1))
}

/**
 * A chat built from `@sixb/app` as the public docs show, whose send was wrapped before the composer
 * said where a message goes: it passes on three arguments.
 */
function OwnChat() {
  const conversation = useAgentConversation({ threadId: "thr_1", onThreadCreated: () => {} })
  const { onSend } = conversation.composerProps
  return (
    <>
      <PendingMessages {...conversation.pendingProps} />
      <Composer
        {...conversation.composerProps}
        onSend={(text, attachments, context) => onSend(text, attachments, context)}
      />
    </>
  )
}

/** A chat of the reader's own, which reads the conversation's turn and errors as data. */
function ConversationProbe() {
  const conversation = useAgentConversation({ threadId: "thr_1", onThreadCreated: () => {} })
  const { kind, canStop, canRetry, canContinue } = conversation.turn

  return (
    <>
      <output aria-label="turn">
        {JSON.stringify({
          kind,
          canStop,
          canRetry,
          canContinue,
          ...(conversation.turn.kind === "responding"
            ? { answeringFor: conversation.turn.answeringFor }
            : {}),
        })}
      </output>
      <output aria-label="errors">
        {JSON.stringify({ send: conversation.sendError, messages: conversation.messagesError })}
      </output>
      <output aria-label="continuing">{JSON.stringify(conversation.turn.continuing)}</output>
      <button type="button" onClick={() => void conversation.send("And Globex?", [], [])}>
        Send
      </button>
      <button type="button" onClick={() => void conversation.continue()}>
        Continue
      </button>
    </>
  )
}

function renderConversation(as: "alice" | "bob", scenario: Partial<Scenario> = {}) {
  const { state, requests, queryClient } = serve(as, scenario)
  const view = render(
    <QueryClientProvider client={queryClient}>
      <ConversationProbe />
    </QueryClientProvider>
  )
  const read = (name: "turn" | "errors" | "continuing"): unknown =>
    JSON.parse(view.getByRole("status", { name }).textContent ?? "null")

  return { view, state, requests, read }
}

describe("a turn as data", () => {
  const running = (requestedBy: typeof alice | typeof bob) => ({
    thread: thread({ activeRunId: "run_2" }),
    runs: [run({ id: "run_2", status: "running", triggerMessageId: "msg_3", requestedBy })],
  })

  // Removal proof: drop canStopRun from canStop in useAgentConversation; Bob may stop Alice's.
  test("an answer in flight says who asked for it, and whether the reader may stop it", async () => {
    const others = renderConversation("bob", running(alice))
    await waitFor(() =>
      expect(others.read("turn")).toEqual({
        kind: "responding",
        canStop: false,
        canRetry: false,
        canContinue: false,
        answeringFor: {
          type: "user",
          id: "usr_alice",
          displayName: "Alice Martin",
          isReader: false,
        },
      })
    )
    others.view.unmount()

    const own = renderConversation("bob", running(bob))
    await waitFor(() =>
      expect(own.read("turn")).toMatchObject({
        kind: "responding",
        canStop: true,
        answeringFor: null,
      })
    )
    own.view.unmount()

    const owner = renderConversation("alice", running(bob))
    await waitFor(() =>
      expect(owner.read("turn")).toMatchObject({
        kind: "responding",
        canStop: true,
        answeringFor: { id: "usr_bob", displayName: "Bob Durand" },
      })
    )
  })

  // Removal proof: drop canRetryRun from canRetry in useAgentConversation; Bob may retry it.
  test("a turn that failed is retried by whoever asked for it", async () => {
    const failed = { runs: [run({ id: "run_2", status: "failed", requestedBy: alice })] }

    const participant = renderConversation("bob", failed)
    await waitFor(() =>
      expect(participant.read("turn")).toEqual({
        kind: "failed",
        canStop: false,
        canRetry: false,
        canContinue: false,
      })
    )
    participant.view.unmount()

    const requester = renderConversation("alice", failed)
    await waitFor(() => expect(requester.read("turn")).toMatchObject({ canRetry: true }))
  })

  test("an answer cut short can be continued", async () => {
    const cutShort = {
      ...messages[1],
      annotations: [
        {
          code: "output_limit_reached",
          severity: "warning",
          scope: "run",
          message: "Developer copy.",
        },
      ],
    }
    const { read } = renderConversation("bob", { messages: [messages[0], cutShort] })

    await waitFor(() =>
      expect(read("turn")).toEqual({
        kind: "idle",
        canStop: false,
        canRetry: false,
        canContinue: true,
      })
    )
  })

  // Removal proof: set turn.continuing from composerPending again; it reads true while a message
  // is sent.
  test("a turn is continuing while Continue is asked for, not while a message is sent", async () => {
    const cutShort = {
      ...messages[1],
      annotations: [
        {
          code: "output_limit_reached",
          severity: "warning",
          scope: "run",
          message: "Developer copy.",
        },
      ],
    }
    const gated = () => {
      let release = () => {}
      const postGate = new Promise<void>((resolve) => {
        release = resolve
      })
      return { postGate, release: () => act(async () => release()) }
    }
    const posted = (requests: readonly string[]) =>
      requests.some((entry) => entry.startsWith("POST /api/agent-threads/thr_1/messages"))

    const sending = gated()
    const send = renderConversation("bob", {
      messages: [messages[0], cutShort],
      postGate: sending.postGate,
    })
    await waitFor(() => expect(send.read("turn")).toMatchObject({ canContinue: true }))
    fireEvent.click(send.view.getByRole("button", { name: "Send" }))
    await waitFor(() => expect(posted(send.requests)).toBe(true))
    expect(send.read("continuing")).toBe(false)
    await sending.release()
    send.view.unmount()

    const continuing = gated()
    const resume = renderConversation("bob", {
      messages: [messages[0], cutShort],
      postGate: continuing.postGate,
    })
    await waitFor(() => expect(resume.read("turn")).toMatchObject({ canContinue: true }))
    fireEvent.click(resume.view.getByRole("button", { name: "Continue" }))
    await waitFor(() => expect(posted(resume.requests)).toBe(true))
    expect(resume.read("continuing")).toBe(true)
    await continuing.release()
    await waitFor(() => expect(resume.read("continuing")).toBe(false))
  })

  // Removal proof: return labels from the hook again; the errors read as sentences.
  test("errors are codes the chat words itself", async () => {
    const answering = run({ id: "run_2", status: "running", triggerMessageId: "msg_3" })
    const busy = renderConversation("bob", {
      afterPost: () => {
        busy.state.thread = thread({ activeRunId: "run_2" })
        busy.state.runs = [answering]
      },
    })
    await waitFor(() => expect(busy.read("turn")).toMatchObject({ kind: "idle" }))

    fireEvent.click(busy.view.getByRole("button", { name: "Send" }))

    await waitFor(() =>
      expect(busy.read("errors")).toEqual({
        send: { code: "busy", someoneElse: true },
        messages: null,
      })
    )
    busy.view.unmount()

    const unreadable = renderConversation("bob", { messagesStatus: 500 })
    await waitFor(() =>
      expect(unreadable.read("errors")).toEqual({ send: null, messages: { code: "load" } })
    )
  })
})

describe("live changes", () => {
  // Removal proof: drop the refreshThread call from the activity handler; the stream never opens.
  test("a participant follows another participant's turn live", async () => {
    const { view, state, requests } = renderChat("bob")
    expect(await view.findByText("Why did Acme slip?")).toBeDefined()
    const activity = await subscribeActivity()
    expect(subscriptions().some((message) => message.includes('"run_2"'))).toBe(false)

    // Alice asks; the server now says her run holds the thread.
    state.thread = thread({ activeRunId: "run_2" })
    state.runs = [run({ id: "run_2", status: "running", triggerMessageId: "msg_3" })]
    const before = threadReads(requests)
    await act(async () => activity.onmessage?.(activityEvent("run_2")))

    await waitFor(() => expect(threadReads(requests)).toBeGreaterThan(before))
    await subscribeActivity()
    await waitFor(() =>
      expect(
        subscriptions().some(
          (message) => message.includes('"type":"subscribe"') && message.includes('"run_2"')
        )
      ).toBe(true)
    )
  })

  // Removal proof: drop `event.runId !== activeRunId` from the activity handler.
  test("events of the run the reader already follows read only the lists again", async () => {
    const { view, requests } = renderChat("bob", {
      thread: thread({ activeRunId: "run_2" }),
      runs: [run({ id: "run_2", status: "running", triggerMessageId: "msg_3", requestedBy: bob })],
    })
    expect(await view.findByRole("button", { name: "Stop generating" })).toBeDefined()
    const activity = await subscribeActivity()

    const before = threadReads(requests)
    const lists = requests.filter((entry) => entry.startsWith("GET /api/agent-threads?")).length
    await act(async () => activity.onmessage?.(activityEvent("run_2", "running")))

    await waitFor(() =>
      expect(
        requests.filter((entry) => entry.startsWith("GET /api/agent-threads?")).length
      ).toBeGreaterThan(lists)
    )
    expect(threadReads(requests)).toBe(before)
  })

  // Removal proof: make onSubscribed refresh only the lists.
  test("a feed that subscribes again reads the open thread again", async () => {
    const { view, requests } = renderChat("bob")
    expect(await view.findByText("Why did Acme slip?")).toBeDefined()

    const before = threadReads(requests)
    await subscribeActivity()

    await waitFor(() => expect(threadReads(requests)).toBeGreaterThan(before))
  })

  // Removal proof: drop `!threadGone` from the thread selection in useAgentConversation; the last
  // copy then keeps showing.
  test("a participant removed while reading is told so", async () => {
    const { view, queryClient, state } = renderChat("bob")
    expect(await view.findByText("Why did Acme slip?")).toBeDefined()

    state.threadStatus = 404
    await act(() =>
      queryClient.refetchQueries({
        predicate: (query) => JSON.stringify(query.queryKey).includes('"_id":"getAgentThread"'),
      })
    )

    expect(await view.findByText("You no longer take part in this thread.")).toBeDefined()
  })
})

describe("the threads page", () => {
  const shared = [thread({ id: "thr_3", title: "Pipeline review", messageCount: 4 })]

  /** The page of every thread, as the reader opens it. */
  function openThreads(as: "alice" | "bob" | null, scenario: Partial<Scenario> = {}) {
    const { queryClient, requests } = serve(as, scenario)
    const view = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <AgentThreads onSelectThread={() => {}} onNewThread={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    return { page: within(view.container), requests }
  }

  // Removal proof: drop the shared Filter from AgentThreads.
  test("lists the conversations shared with the reader apart, with their owner", async () => {
    const { page } = openThreads("bob", { shared })

    fireEvent.click(await page.findByRole("button", { name: "Shared with me 1" }))

    expect(page.getByText("Pipeline review")).toBeDefined()
    expect(page.getByText(/Alice Martin/)).toBeDefined()
  })

  // Removal proof: page the own list under every filter in AgentThreads.
  test("counts every shared conversation, and pages and fails on its own", async () => {
    const { page, requests } = openThreads("bob", {
      shared,
      sharedTotal: 51,
      sharedHasMore: true,
      ownHasMore: true,
    })

    expect(await page.findByRole("button", { name: "Load more threads" })).toBeDefined()

    fireEvent.click(await page.findByRole("button", { name: "Shared with me 51" }))
    fireEvent.click(page.getByRole("button", { name: "Load more threads" }))

    await waitFor(() =>
      expect(requests).toContain(
        "GET /api/agent-threads?sharedWithMe=true&limit=50&order=desc&offset=50"
      )
    )
  })

  // Removal proof: drop the shared error from AgentThreads' errors.
  test("says when the shared conversations cannot be read", async () => {
    const { page } = openThreads("bob", { sharedStatus: 500, ownHasMore: true })

    expect(await page.findByText("Could not load the threads shared with you.")).toBeDefined()
    expect(page.getByRole("button", { name: "Load more threads" })).toBeDefined()
  })

  // Removal proof: show messages.empty under every filter in AgentThreads.
  test("an empty shared list says what will appear there", async () => {
    const { page } = openThreads("bob")

    fireEvent.click(await page.findByRole("button", { name: "Shared with me" }))

    expect(page.getByText("Threads others share with you appear here.")).toBeDefined()
  })

  test("nothing to share from, nothing shared with: no filter without a signed-in user", async () => {
    const { page } = openThreads(null)

    expect(await page.findByText("Your threads with the agent appear here.")).toBeDefined()
    expect(page.queryByRole("button", { name: /^Shared with me/ })).toBeNull()
  })
})

describe("on a phone", () => {
  afterEach(() => browser.happyDOM.setViewport({ width: 1024, height: 768 }))

  // Removal proof: always render the Dialog in ThreadPeople; no drawer then opens.
  test("who takes part opens in a bottom drawer, with the same actions", async () => {
    browser.happyDOM.setViewport({ width: 390, height: 844 })
    const { view } = renderChat("bob")

    const dialog = await openPeople(view, /^2 people in this thread$/)

    expect(document.querySelector("[data-vaul-drawer]")).not.toBeNull()
    expect(dialog.getByText("Alice Martin")).toBeDefined()
    expect(dialog.getByRole("button", { name: "Leave thread" })).toBeDefined()
    expect(dialog.getByRole("button", { name: "Continue in my own thread" })).toBeDefined()
  })
})
