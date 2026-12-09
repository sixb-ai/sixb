import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import { client } from "@sixb/client"
import { getAuthSessionQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { useLayoutEffect } from "react"
import { MemoryRouter } from "react-router-dom"
import { AgentChat } from "../src/agent/agent-chat"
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
  "localStorage",
])

const originalConfig = client.getConfig()
// Generated query keys carry the client's base URL, so it is set before any key is built.
client.setConfig({ baseUrl: "https://api.sixb.test" })

const previousWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")

class FakeSocket {
  static readonly OPEN = 1
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: (() => void) | null = null
  onerror: (() => void) | null = null
  onclose: (() => void) | null = null
  send(): void {}
  close(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
}

// Radix picks its layout effect when it loads, a no-op without a `document`; see
// agent-model-auto.test.tsx.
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
  cleanup()
  await new Promise((resolve) => setTimeout(resolve, 0))
  client.setConfig({ fetch: originalConfig.fetch })
  browser.localStorage.clear()
})

afterAll(() => {
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
  client.setConfig({ baseUrl: originalConfig.baseUrl })
  if (previousWebSocket) Object.defineProperty(globalThis, "WebSocket", previousWebSocket)
  else Reflect.deleteProperty(globalThis, "WebSocket")
})

const at = "2026-11-06T09:00:00.000Z"
const dana = { type: "user", id: "usr_dana" } as const
const QUESTION = "Which invoices are due?"

function thread(id: string) {
  return {
    id,
    projectId: "proj",
    ownerPrincipal: dana,
    owner: { ...dana, displayName: "Dana Reyes" },
    participants: [],
    title: "Invoices",
    status: "active",
    messageCount: 0,
    activeRunId: null,
    createdAt: at,
    updatedAt: at,
    approvalMode: "manual",
    approvalModeSource: "fallback",
  }
}

/** Requests the test holds open: each answers once its gate opens. */
interface Gates {
  readonly createThread?: Promise<unknown>
  readonly postMessage?: Promise<unknown>
  readonly messages?: Promise<unknown>
}

function api(gates: Gates) {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname
    const method = request.method

    if (path === "/api/agent") {
      return Response.json({ name: "Sixb", model: { provider: "gateway", modelId: "sonnet" } })
    }
    if (path === "/api/models") {
      return Response.json({
        language: [
          {
            provider: "gateway",
            modelId: "sonnet",
            name: "Sonnet",
            isDefault: true,
            publisher: { id: "anthropic", name: "Anthropic" },
            capabilities: { input: ["text"], output: ["text"], reasoning: false },
            reasoningLevels: ["provider-default"],
          },
        ],
        image: [],
        audio: { speech: [], transcription: [] },
        capabilities: { run: false },
      })
    }
    if (path === "/api/agent/preferences") {
      return Response.json({ approvalMode: "manual", approvalModeSource: "fallback" })
    }
    if (path === "/api/agent-approvals" || /^\/api\/agent-threads\/[^/]+\/approvals$/.test(path)) {
      return Response.json({ approvals: [], hasMore: false, total: 0 })
    }
    if (path === "/api/agent-threads" && method === "POST") {
      await gates.createThread
      return Response.json({ thread: thread("thr_new") }, { status: 201 })
    }
    if (path === "/api/agent-threads") {
      return Response.json({ threads: [], hasMore: false, total: 0 })
    }

    const [, threadId, part] = path.match(/^\/api\/agent-threads\/([^/]+)(?:\/(.+))?$/) ?? []
    if (threadId && part === undefined) return Response.json(thread(threadId))
    if (threadId && part === "messages" && method === "POST") {
      await gates.postMessage
      return Response.json(
        {
          run: {
            id: "run_1",
            projectId: "proj",
            threadId,
            triggerMessageId: "msg_1",
            status: "queued",
            attempt: 0,
            streamId: "stream_1",
            requestedBy: dana,
            createdAt: at,
          },
        },
        { status: 202 }
      )
    }
    if (threadId && part === "messages") {
      await gates.messages
      return Response.json({ messages: [], authors: [], hasMore: false, total: 0 })
    }
    if (threadId && part === "runs") return Response.json({ runs: [], hasMore: false, total: 0 })
    if (threadId && part === "inbox") return Response.json({ items: [] })
    if (path === "/api/object-types") return Response.json([])

    return Response.json({ error: "Not found" }, { status: 404 })
  }
}

function signedIn(gates: Gates): QueryClient {
  client.setConfig({ fetch: Object.assign(api(gates), { preconnect: fetch.preconnect }) })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(getAuthSessionQueryKey(), {
    authenticated: true,
    user: { id: dana.id, email: "dana@acme.test", displayName: "Dana Reyes", groupIds: [] },
    session: { id: "ses_1", expiresAt: "2026-12-01T00:00:00.000Z" },
  })
  return queryClient
}

function renderChat(
  queryClient: QueryClient,
  threadId: string | null,
  onNavigateThread: (threadId: string) => void = () => {}
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <AgentChat
          threadId={threadId}
          onNavigateHome={() => {}}
          onNavigateThread={onNavigateThread}
        />
      </MemoryRouter>
    </QueryClientProvider>
  )
}

/**
 * React DOM was imported before Happy DOM, so it sees typing through its fallback: a keyup in the
 * field that has focus.
 */
async function send(view: ReturnType<typeof render>, text: string) {
  const input = await view.findByRole("textbox", { name: "Message" })
  fireEvent.focusIn(input)
  fireEvent.input(input, { target: { value: text } })
  fireEvent.keyUp(input, { key: text.at(-1) })
  fireEvent.keyDown(input, { key: "Enter" })
}

describe("a message the reader sends", () => {
  // Guard proof: set the pending message only after `createThread` resolves, as before; nothing
  // shows until the conversation exists.
  test("shows at once from Home, answering, before its conversation exists", async () => {
    const created = Promise.withResolvers<void>()
    const queryClient = signedIn({ createThread: created.promise })
    const opened: string[] = []
    const view = renderChat(queryClient, null, (threadId) => opened.push(threadId))

    await send(view, QUESTION)

    expect(await view.findByText(QUESTION)).toBeDefined()
    expect(view.getByRole("status", { name: "Agent is working" })).toBeDefined()
    expect(opened).toEqual([])

    created.resolve()
    await waitFor(() => expect(opened).toEqual(["thr_new"]))
  })

  // Guard proof: keep the pending message and turn in `useState` in useAgentConversation, as
  // before; the thread's own page mounts a conversation without them and says it is loading.
  test("is there the moment the thread's page opens, with its answer starting", async () => {
    const messages = Promise.withResolvers<void>()
    const queryClient = signedIn({ messages: messages.promise })
    const opened: string[] = []
    const home = renderChat(queryClient, null, (threadId) => opened.push(threadId))

    await send(home, QUESTION)
    await waitFor(() => expect(opened).toEqual(["thr_new"]))
    home.unmount()

    // The thread's route renders a conversation of its own, its messages still loading.
    const page = renderChat(queryClient, "thr_new")

    expect(await page.findByText(QUESTION)).toBeDefined()
    expect(page.getByRole("status", { name: "Agent is working" })).toBeDefined()
    expect(page.queryByText("Loading conversation…")).toBeNull()
    messages.resolve()
  })

  // Guard proof: drop `sendInFlight` from the presentation in useAgentConversation; the turn
  // shows answering only once the API accepts the message.
  test("starts its answer from Enter in an open conversation", async () => {
    const accepted = Promise.withResolvers<void>()
    const queryClient = signedIn({ postMessage: accepted.promise })
    const view = renderChat(queryClient, "thr_1")

    await send(view, QUESTION)

    expect(await view.findByText(QUESTION)).toBeDefined()
    expect(view.getByRole("status", { name: "Agent is working" })).toBeDefined()
    accepted.resolve()
  })
})
