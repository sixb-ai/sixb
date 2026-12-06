import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test"
import { client } from "@sixb/client"
import { getAuthSessionQueryKey } from "@sixb/client/hooks"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import { useLayoutEffect, useState } from "react"
import { MemoryRouter } from "react-router-dom"
import { AgentChat } from "../src/agent/agent-chat"
import { DANA, FakeAgentServer, FakeSocket, sockets } from "./helpers/agent-server"
import { installDom } from "./helpers/dom"

/**
 * A conversation through its whole life, against a fake API that keeps what the real one keeps.
 * Each test records every state the page passes through between its steps, so a frame where a
 * message vanished, showed twice, or the answer stopped looking busy fails the test, not only the
 * state the page settles in.
 */

const browser = installDom([
  "document",
  "navigator",
  "Node",
  "NodeFilter",
  "Element",
  "HTMLElement",
  "HTMLFormElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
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
  // A steer's message rises from the tray line it leaves, found by an escaped key.
  "CSS",
])

const originalConfig = client.getConfig()
// Generated query keys carry the client's base URL, so it is set before any key is built.
client.setConfig({ baseUrl: "https://api.sixb.test" })
const previousWebSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")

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
  sockets.length = 0
  browser.localStorage.clear()
})

afterAll(() => {
  mock.module(layoutEffect, () => ({ useLayoutEffect: loaded }))
  client.setConfig({ baseUrl: originalConfig.baseUrl })
  if (previousWebSocket) Object.defineProperty(globalThis, "WebSocket", previousWebSocket)
  else Reflect.deleteProperty(globalThis, "WebSocket")
})

const QUESTION = "Which invoices are due this week?"
const STREAMED = "Three invoices"
const ANSWER = "Three invoices are due: INV-204, INV-211 and INV-219."

/**
 * The app as a reader moves through it: Home, then a thread's page. A thread's route renders a
 * conversation of its own, as the app's routes do, so moving between them remounts it.
 */
function renderApp(server: FakeAgentServer, start: string | null) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  queryClient.setQueryData(getAuthSessionQueryKey(), {
    authenticated: true,
    user: { id: DANA.id, email: "dana@acme.test", displayName: "Dana Reyes", groupIds: [] },
    session: { id: "ses_1", expiresAt: "2026-12-01T00:00:00.000Z" },
  })
  const opened: (string | null)[] = []
  let go: (threadId: string | null) => void = () => {}

  function App() {
    const [threadId, setThreadId] = useState(start)
    go = (next) => {
      opened.push(next)
      setThreadId(next)
    }
    return (
      <AgentChat
        key={threadId ?? "home"}
        threadId={threadId}
        onNavigateHome={() => go(null)}
        onNavigateThread={(next) => go(next)}
      />
    )
  }

  const view = render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <App />
      </MemoryRouter>
    </QueryClientProvider>
  )
  return {
    view,
    server,
    opened,
    open: (threadId: string | null) => act(() => go(threadId)),
  }
}

type App = ReturnType<typeof renderApp>

/**
 * React DOM was imported before Happy DOM, so it sees typing through its fallback: a keyup in the
 * field that has focus.
 */
async function send(app: App, text: string) {
  const input = await app.view.findByRole("textbox", { name: "Message" })
  fireEvent.focusIn(input)
  fireEvent.input(input, { target: { value: text } })
  fireEvent.keyUp(input, { key: text.at(-1) })
  fireEvent.keyDown(input, { key: "Enter" })
}

function composerText(app: App): string {
  return (app.view.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value
}

/**
 * How many times the reader sees the text as a whole element of its own. What is hidden from them,
 * such as the copy the input measures its width with, does not count.
 */
function shown(root: HTMLElement, text: string): number {
  let count = 0
  for (const element of root.querySelectorAll("p, span, div")) {
    if (element.textContent !== text || element.closest('[aria-hidden="true"]')) continue
    if (![...element.children].some((child) => child.textContent === text)) count++
  }
  return count
}

function working(root: HTMLElement): boolean {
  return root.querySelector('[role="status"][aria-label="Agent is working"]') !== null
}

/**
 * Every distinct state the page passes through, as a line: how many times each text shows, and
 * whether the answer looks busy. Read after each commit the DOM makes, not only when a step ends.
 */
function record(root: HTMLElement, texts: Record<string, string>) {
  const probe = () =>
    [
      ...Object.entries(texts).map(([name, text]) => `${name}=${shown(root, text)}`),
      `working=${working(root) ? 1 : 0}`,
    ].join(" ")
  const states = [probe()]
  const observer = new MutationObserver(() => {
    const next = probe()
    if (states.at(-1) !== next) states.push(next)
  })
  observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true })
  return {
    states,
    /** The states since the last call, the last of them still current. */
    take(): string[] {
      const taken = [...states]
      states.splice(0, states.length - 1)
      return taken
    },
    stop: () => observer.disconnect(),
  }
}

/** Lets every request and render the last step started settle. */
async function settle() {
  for (let index = 0; index < 5; index++) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
  }
}

describe("a follow-up in an open conversation", () => {
  test("shows once from Enter to its answer, busy the whole way, in the same element", async () => {
    const server = new FakeAgentServer()
    server.seedThread("thr_1", "Invoices", { question: "Hello", answer: "Hi Dana." })
    const app = renderApp(server, "thr_1")
    const root = app.view.container
    await app.view.findByText("Hi Dana.")

    const accepted = Promise.withResolvers<void>()
    server.hold("postMessage", { gate: accepted.promise })
    const states = record(root, { question: QUESTION, streamed: STREAMED, answer: ANSWER })
    await send(app, QUESTION)

    // At once: the message, the answer starting, and an empty input.
    expect(shown(root, QUESTION)).toBe(1)
    expect(working(root)).toBe(true)
    expect(composerText(app)).toBe("")
    const bubble = app.view.getByText(QUESTION)

    accepted.resolve()
    await settle()
    const run = server.activeRun("thr_1")
    await act(async () => server.startAnswer(run.id, STREAMED))
    await settle()
    await act(async () => server.finishAnswer(run.id, ANSWER))
    await settle()

    expect(shown(root, ANSWER)).toBe(1)
    expect(working(root)).toBe(false)
    // The element the reader saw at Enter is the one the saved message shows in.
    expect(bubble.isConnected).toBe(true)
    expect(states.take()).toEqual([
      "question=0 streamed=0 answer=0 working=0",
      "question=1 streamed=0 answer=0 working=1",
      "question=1 streamed=1 answer=0 working=0",
      "question=1 streamed=0 answer=1 working=0",
    ])
    states.stop()
  })
})

describe("a new conversation from Home", () => {
  test("shows once from Enter through its own page to the answer, busy the whole way", async () => {
    const server = new FakeAgentServer()
    const app = renderApp(server, null)
    await app.view.findByRole("textbox", { name: "Message" })

    const created = Promise.withResolvers<void>()
    server.hold("createThread", { gate: created.promise })
    const home = record(app.view.container, {
      question: QUESTION,
      streamed: STREAMED,
      answer: ANSWER,
    })
    await send(app, QUESTION)

    expect(shown(app.view.container, QUESTION)).toBe(1)
    expect(working(app.view.container)).toBe(true)
    expect(composerText(app)).toBe("")

    created.resolve()
    await waitFor(() => expect(app.opened.length).toBe(1))
    await settle()
    const threadId = app.opened[0] as string
    const run = server.activeRun(threadId)
    await act(async () => server.startAnswer(run.id, STREAMED))
    await settle()
    await act(async () => server.finishAnswer(run.id, ANSWER))
    await settle()

    expect(shown(app.view.container, QUESTION)).toBe(1)
    expect(shown(app.view.container, ANSWER)).toBe(1)
    expect(working(app.view.container)).toBe(false)
    // The page changed under the same container: no frame without the message, none with two.
    expect(home.take()).toEqual([
      "question=0 streamed=0 answer=0 working=0",
      "question=1 streamed=0 answer=0 working=1",
      "question=1 streamed=1 answer=0 working=0",
      "question=1 streamed=0 answer=1 working=0",
    ])
    home.stop()
  })
})

const STEER = "Include the overdue ones too."
const OTHER = "What did the Newark visit find?"

/** An open conversation whose turn for the question is answering. */
async function answering(server: FakeAgentServer) {
  server.seedThread("thr_1", "Invoices", { question: "Hello", answer: "Hi Dana." })
  const app = renderApp(server, "thr_1")
  await app.view.findByText("Hi Dana.")
  await send(app, QUESTION)
  await settle()
  const run = server.activeRun("thr_1")
  await act(async () => server.startAnswer(run.id, STREAMED))
  await settle()
  return { app, run, root: app.view.container }
}

describe("beside an answer in flight", () => {
  // Guard proof: drop the `setWaitingItems` that adds the waiting item in useAgentConversation's
  // send(); the steer shows only once the inbox reads again. Key the tray's lines by `item.id`
  // alone, and its line is a new element once the API names the message.
  test("a steer shows in the tray from Enter, and in the conversation once the turn reads it", async () => {
    const server = new FakeAgentServer()
    const { app, run, root } = await answering(server)
    const accepted = Promise.withResolvers<void>()
    server.hold("postMessage", { gate: accepted.promise })
    const states = record(root, { steer: STEER, answer: ANSWER })

    await send(app, STEER)

    expect(shown(root, STEER)).toBe(1)
    expect(composerText(app)).toBe("")
    const line = app.view.getByText(STEER)
    accepted.resolve()
    await settle()
    expect(server.thread("thr_1").inbox).toHaveLength(1)
    // The inbox read takes over the line the reader saw, which neither closes nor opens again.
    expect(line.isConnected).toBe(true)
    await act(async () => server.readInbox(run.id))
    await settle()
    await act(async () => server.finishAnswer(run.id, ANSWER))
    await settle()

    expect(shown(root, STEER)).toBe(1)
    expect(shown(root, ANSWER)).toBe(1)
    // From the tray to the conversation, it never leaves the page and never shows twice.
    expect(states.take().filter((state) => !state.startsWith("steer=1"))).toEqual([
      "steer=0 answer=0 working=0",
    ])
    states.stop()
  })

  test("Stop says it is stopping at once, then the turn ends and the next message sends", async () => {
    const server = new FakeAgentServer()
    const { app, run, root } = await answering(server)
    const cancelled = Promise.withResolvers<void>()
    server.hold("cancel", { gate: cancelled.promise })

    const stop = app.view.getByRole("button", { name: "Stop generating" }) as HTMLButtonElement
    fireEvent.click(stop)

    // Before the API answers, Stop spins and takes no second press.
    expect(stop.disabled).toBe(true)
    cancelled.resolve()
    await settle()
    await act(async () => server.endCancelled(run.id))
    await settle()
    expect(app.view.queryByRole("button", { name: "Stop generating" })).toBeNull()
    expect(working(root)).toBe(false)

    await send(app, OTHER)
    expect(shown(root, OTHER)).toBe(1)
    expect(working(root)).toBe(true)
    await settle()
    expect(server.activeRun("thr_1").triggerMessageId).not.toBe(run.triggerMessageId)
  })

  test("a refused Stop says so, and the answer keeps going", async () => {
    const server = new FakeAgentServer()
    const { app, root } = await answering(server)
    server.hold("cancel", { status: 500 })

    fireEvent.click(app.view.getByRole("button", { name: "Stop generating" }))
    await settle()

    const stop = app.view.getByRole("button", { name: "Stop generating" }) as HTMLButtonElement
    expect(stop.disabled).toBe(false)
    expect(shown(root, STREAMED)).toBe(1)
    expect(app.view.getByRole("alert").textContent).not.toBe("")
  })
})

describe("a message that does not go through", () => {
  test("in an open conversation, leaves the transcript and comes back to the input, said why", async () => {
    const server = new FakeAgentServer()
    server.seedThread("thr_1", "Invoices", { question: "Hello", answer: "Hi Dana." })
    const app = renderApp(server, "thr_1")
    const root = app.view.container
    await app.view.findByText("Hi Dana.")
    const refused = Promise.withResolvers<void>()
    server.hold("postMessage", { gate: refused.promise, status: 500 })
    const states = record(root, { question: QUESTION })

    await send(app, QUESTION)
    expect(shown(root, QUESTION)).toBe(1)
    refused.resolve()
    await settle()

    expect(shown(root, QUESTION)).toBe(0)
    expect(working(root)).toBe(false)
    expect(composerText(app)).toBe(QUESTION)
    expect(app.view.getByText("Couldn't send your message. Please try again.")).toBeDefined()
    expect(states.take()).toEqual([
      "question=0 working=0",
      "question=1 working=1",
      "question=0 working=0",
    ])
    states.stop()
  })

  test("from Home, stays on Home with the words back in the input", async () => {
    const server = new FakeAgentServer()
    const app = renderApp(server, null)
    const root = app.view.container
    await app.view.findByRole("textbox", { name: "Message" })
    server.hold("createThread", { status: 500 })

    await send(app, QUESTION)
    await settle()

    expect(app.opened).toEqual([])
    expect(shown(root, QUESTION)).toBe(0)
    expect(working(root)).toBe(false)
    expect(composerText(app)).toBe(QUESTION)
    expect(app.view.getByText("Couldn't send your message. Please try again.")).toBeDefined()
  })

  // Guard proof: drop `retryInFlight` from the presentation in useAgentConversation; Retry waits
  // for the API before the turn looks busy.
  test("a turn that fails before it answers offers Retry, busy at once, and answers", async () => {
    const server = new FakeAgentServer()
    server.seedThread("thr_1", "Invoices", { question: "Hello", answer: "Hi Dana." })
    const app = renderApp(server, "thr_1")
    const root = app.view.container
    await app.view.findByText("Hi Dana.")
    await send(app, QUESTION)
    await settle()
    const run = server.activeRun("thr_1")
    await act(async () => server.emit(run.id, { type: "agent.run.started" }))
    await act(async () => server.failRun(run.id))
    await settle()
    expect(working(root)).toBe(false)

    const retried = Promise.withResolvers<void>()
    server.hold("retry", { gate: retried.promise })
    fireEvent.click(await app.view.findByRole("button", { name: /Retry|Try again/ }))
    await waitFor(() => expect(working(root)).toBe(true))

    retried.resolve()
    await settle()
    const again = server.activeRun("thr_1")
    expect(again.id).not.toBe(run.id)
    await act(async () => server.startAnswer(again.id, STREAMED))
    await settle()
    await act(async () => server.finishAnswer(again.id, ANSWER))
    await settle()
    expect(shown(root, ANSWER)).toBe(1)
    expect(shown(root, QUESTION)).toBe(1)
    expect(working(root)).toBe(false)
  })
})

describe("moving between conversations while a message is on its way", () => {
  test("the message stays with its own conversation, and is there on the way back", async () => {
    const server = new FakeAgentServer()
    server.seedThread("thr_1", "Invoices", { question: "Hello", answer: "Hi Dana." })
    server.seedThread("thr_2", "Newark", { question: "Newark?", answer: "Newark is fine." })
    const app = renderApp(server, "thr_1")
    const root = app.view.container
    await app.view.findByText("Hi Dana.")
    const accepted = Promise.withResolvers<void>()
    server.hold("postMessage", { gate: accepted.promise })

    await send(app, QUESTION)
    await app.open("thr_2")
    await app.view.findByText("Newark is fine.")
    expect(shown(root, QUESTION)).toBe(0)
    expect(working(root)).toBe(false)

    await app.open("thr_1")
    await app.view.findByText("Hi Dana.")
    expect(shown(root, QUESTION)).toBe(1)
    expect(working(root)).toBe(true)

    accepted.resolve()
    await settle()
    const run = server.activeRun("thr_1")
    await act(async () => server.startAnswer(run.id, STREAMED))
    await settle()
    await act(async () => server.finishAnswer(run.id, ANSWER))
    await settle()
    expect(shown(root, QUESTION)).toBe(1)
    expect(shown(root, ANSWER)).toBe(1)
  })

  // Guard proof: call `showCreatedThread` without `stillHere` in send(); the reader is moved to the
  // new conversation from the one they opened.
  test("a new conversation sent from Home does not pull the reader back once they went elsewhere", async () => {
    const server = new FakeAgentServer()
    server.seedThread("thr_2", "Newark", { question: "Newark?", answer: "Newark is fine." })
    const app = renderApp(server, null)
    await app.view.findByRole("textbox", { name: "Message" })
    const created = Promise.withResolvers<void>()
    server.hold("createThread", { gate: created.promise })

    await send(app, QUESTION)
    await app.open("thr_2")
    created.resolve()
    await settle()

    // The conversation was made and its message sent; the reader stays where they went.
    expect(app.opened).toEqual(["thr_2"])
    expect(server.requests.some((r) => r.method === "POST" && /messages$/.test(r.path))).toBe(true)
    expect(await app.view.findByText("Newark is fine.")).toBeDefined()
  })
})

describe("Enter pressed twice", () => {
  // Guard proof: post without `pendingSends.inOrder` in send(); the second message races the first
  // to the server and starts a turn of its own. Keep `postMessage.isPending` in `composerPending`,
  // and the second Enter does nothing.
  test("sends the second message beside the first, not instead of it or as another turn", async () => {
    const server = new FakeAgentServer()
    server.seedThread("thr_1", "Invoices", { question: "Hello", answer: "Hi Dana." })
    const app = renderApp(server, "thr_1")
    const root = app.view.container
    await app.view.findByText("Hi Dana.")
    const accepted = Promise.withResolvers<void>()
    server.hold("postMessage", { gate: accepted.promise })

    await send(app, QUESTION)
    await send(app, STEER)
    expect(shown(root, QUESTION)).toBe(1)
    expect(shown(root, STEER)).toBe(1)
    // Both are sent before the first is accepted: the second must not race it to the server.
    await settle()

    accepted.resolve()
    await settle()
    const runs = server.thread("thr_1").runs.filter((run) => run.status === "queued")
    expect(runs).toHaveLength(1)
    expect(shown(root, QUESTION)).toBe(1)
    expect(shown(root, STEER)).toBe(1)
  })
})

describe("more of what a reader does mid-answer", () => {
  // Guard proof: return early from recordAcceptedSend before its `stopRequested` check; nothing
  // stops the turn.
  test("Stop pressed before the message is accepted stops its turn once it exists", async () => {
    const server = new FakeAgentServer()
    server.seedThread("thr_1", "Invoices", { question: "Hello", answer: "Hi Dana." })
    const app = renderApp(server, "thr_1")
    await app.view.findByText("Hi Dana.")
    const accepted = Promise.withResolvers<void>()
    server.hold("postMessage", { gate: accepted.promise })

    await send(app, QUESTION)
    const stop = app.view.getByRole("button", { name: "Stop generating" }) as HTMLButtonElement
    fireEvent.click(stop)
    expect(stop.disabled).toBe(true)

    accepted.resolve()
    await settle()
    const run = server.thread("thr_1").runs[0]
    expect(
      server.requests.filter((r) => r.path.endsWith("/cancel")).map((r) => r.body?.runId)
    ).toEqual([run?.id])
  })

  test("a second Enter on Home while the conversation is made keeps the words, and makes one", async () => {
    const server = new FakeAgentServer()
    const app = renderApp(server, null)
    await app.view.findByRole("textbox", { name: "Message" })
    const created = Promise.withResolvers<void>()
    server.hold("createThread", { gate: created.promise })

    await send(app, QUESTION)
    await send(app, STEER)
    expect(composerText(app)).toBe(STEER)

    created.resolve()
    await waitFor(() => expect(app.opened.length).toBe(1))
    await settle()
    expect(
      server.requests.filter((r) => r.method === "POST" && r.path === "/api/agent-threads")
    ).toHaveLength(1)
  })

  // Guard proof: drop `continuingHere` from the presentation in useAgentConversation; Continue waits
  // for the API before the turn looks busy.
  test("Continue on an answer cut short looks busy at once and goes on", async () => {
    const server = new FakeAgentServer()
    const { app, run, root } = await answering(server)
    await act(async () => server.failMidAnswer(run.id, STREAMED))
    await settle()
    const accepted = Promise.withResolvers<void>()
    server.hold("postMessage", { gate: accepted.promise })

    fireEvent.click(await app.view.findByRole("button", { name: "Continue" }))
    expect(working(root)).toBe(true)

    accepted.resolve()
    await settle()
    const again = server.activeRun("thr_1")
    expect(again.id).not.toBe(run.id)
    await act(async () => server.startAnswer(again.id, "are due"))
    await settle()
    await act(async () => server.finishAnswer(again.id, ANSWER))
    await settle()
    expect(shown(root, ANSWER)).toBe(1)
    expect(working(root)).toBe(false)
  })

  // Guard proof: keep a withdrawn line in PendingMessages' `items`; it stays until the inbox reads
  // again.
  test("a steer taken back leaves the tray at once, and comes back if that is refused", async () => {
    const server = new FakeAgentServer()
    const { app, root } = await answering(server)
    await send(app, STEER)
    await settle()
    const taken = Promise.withResolvers<void>()
    server.hold("withdraw", { gate: taken.promise, status: 500 })

    fireEvent.click(await app.view.findByRole("button", { name: "Withdraw this message" }))
    expect(shown(root, STEER)).toBe(0)

    taken.resolve()
    await settle()
    expect(shown(root, STEER)).toBe(1)
    expect(app.view.getByRole("alert").textContent).not.toBe("")
  })

  // Guard proof: ignore the asked mode in PendingMessages' `items`; the line says where it goes only
  // once the inbox reads again.
  test("a steer moved to after the answer says so at once", async () => {
    const server = new FakeAgentServer()
    const { app, root } = await answering(server)
    await send(app, STEER)
    await settle()
    const moved = Promise.withResolvers<void>()
    server.hold("move", { gate: moved.promise })
    expect(root.textContent).toContain("Adds to this answer")

    fireEvent.click(await app.view.findByRole("button", { name: "Send once this answer ends" }))
    expect(root.textContent).toContain("Sent once this answer ends")
    expect(root.textContent).not.toContain("Adds to this answer")

    moved.resolve()
    await settle()
    expect(server.thread("thr_1").inbox[0]?.mode).toBe("queue")
    expect(root.textContent).toContain("Sent once this answer ends")
  })

  // Guard proof: rethrow every refusal in send()'s `inOrder` task; the server's "someone else's
  // turn" refusal sends the words back to the input with an error.
  test("a steer the server says is someone else's turn waits after it instead", async () => {
    const server = new FakeAgentServer()
    const { app, root } = await answering(server)
    server.hold("postMessage", { status: 403, code: "not_run_requester" })

    await send(app, STEER)
    await settle()

    expect(shown(root, STEER)).toBe(1)
    expect(composerText(app)).toBe("")
    expect(app.view.queryByText("Couldn't send your message. Please try again.")).toBeNull()
    expect(server.thread("thr_1").inbox.map((item) => item.mode)).toEqual(["queue"])
    expect(root.textContent).toContain("Sent once this answer ends")
  })

  test("a refused steer leaves the tray and comes back to the input", async () => {
    const server = new FakeAgentServer()
    const { app, root } = await answering(server)
    const refused = Promise.withResolvers<void>()
    server.hold("postMessage", { gate: refused.promise, status: 500 })

    await send(app, STEER)
    expect(shown(root, STEER)).toBe(1)
    refused.resolve()
    await settle()

    expect(shown(root, STEER)).toBe(0)
    expect(composerText(app)).toBe(STEER)
    expect(shown(root, STREAMED)).toBe(1)
  })

  test("a conversation opened mid-answer looks busy from its first frame with content", async () => {
    const server = new FakeAgentServer()
    const first = await answering(server)
    first.app.view.unmount()
    sockets.length = 0

    // Opened again, as after a reload: the turn still answers.
    const app = renderApp(server, "thr_1")
    const root = app.view.container
    await app.view.findByText(QUESTION)
    expect(working(root)).toBe(true)
    await settle()
    await act(async () => server.finishAnswer(first.run.id, ANSWER))
    await settle()
    expect(shown(root, ANSWER)).toBe(1)
    expect(working(root)).toBe(false)
  })

  test("an answer that finished while the reader was in another conversation is there on return", async () => {
    const server = new FakeAgentServer()
    server.seedThread("thr_2", "Newark", { question: "Newark?", answer: "Newark is fine." })
    const { app, run, root } = await answering(server)

    await app.open("thr_2")
    await app.view.findByText("Newark is fine.")
    // The turn ends with no one watching it.
    const thread = server.thread("thr_1")
    thread.messages.push({
      ...thread.messages[0],
      id: "msg_answer",
      runId: run.id,
      role: "assistant",
      authorPrincipal: undefined,
      seq: thread.messages.length + 1,
      parts: [{ type: "text", text: ANSWER }],
    })
    run.status = "succeeded"
    run.finishReason = "stop"
    thread.record.activeRunId = null

    await app.open("thr_1")
    await waitFor(() => expect(shown(root, ANSWER)).toBe(1))
    expect(shown(root, QUESTION)).toBe(1)
    expect(working(root)).toBe(false)
  })
})
