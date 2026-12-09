import { client } from "@sixb/client"

/**
 * A fake Sixb API that keeps the agent's threads, messages, turns and inbox, and a socket a test
 * plays the run stream on. A thread test drives a conversation through its whole life with it:
 * sends that start turns, steers and queued messages beside a running one, stops, failures and
 * retries, each answered the way the API answers it, so the UI can be watched between every step.
 */

export const AT = "2026-11-06T09:00:00.000Z"
export const DANA = { type: "user", id: "usr_dana" } as const

type Json = Record<string, unknown>

export interface FakeRun extends Json {
  id: string
  threadId: string
  triggerMessageId: string
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled"
}

export interface FakeThread {
  record: Json
  messages: Json[]
  runs: FakeRun[]
  inbox: Json[]
}

type Route =
  | "createThread"
  | "postMessage"
  | "messages"
  | "cancel"
  | "retry"
  | "runs"
  | "thread"
  | "inbox"
  | "withdraw"
  | "move"

/** A request the test holds open, or answers with an error, once. */
export interface Hold {
  readonly gate?: Promise<unknown>
  readonly status?: number
  readonly code?: string
}

/** Sockets the conversation opens on its turns; the test plays the server through them. */
export const sockets: FakeSocket[] = []

/** The server the sockets answer for: each subscription gets the run's snapshot, as the API sends. */
let answering: FakeAgentServer | null = null

export class FakeSocket {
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
    // It connects on its own a moment later, as a browser's does.
    setTimeout(() => {
      if (this.readyState !== FakeSocket.CONNECTING) return
      this.readyState = FakeSocket.OPEN
      this.onopen?.()
    }, 0)
  }

  send(message: string): void {
    this.sent.push(message)
    const parsed = JSON.parse(message) as { type?: string; runId?: string }
    const server = answering
    if (parsed.type === "subscribe" && parsed.runId && server) {
      const { runId } = parsed
      setTimeout(() => server.sendSnapshot(this, runId), 0)
    }
  }

  close(): void {
    this.readyState = FakeSocket.CLOSED
  }

  addEventListener(): void {}
  removeEventListener(): void {}
}

export class FakeAgentServer {
  readonly threads = new Map<string, FakeThread>()
  readonly requests: { method: string; path: string; body: Json | undefined }[] = []
  private readonly holds = new Map<Route, Hold[]>()
  private ids = 0
  private cursors = 0

  constructor() {
    answering = this
    client.setConfig({
      fetch: Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) => this.fetch(input, init),
        {
          preconnect: fetch.preconnect,
        }
      ),
    })
  }

  /** A thread with a finished exchange in it, as one the reader opens from the list. */
  seedThread(
    id: string,
    title: string,
    exchange?: { question: string; answer: string }
  ): FakeThread {
    const thread: FakeThread = {
      record: threadRecord(id, title),
      messages: [],
      runs: [],
      inbox: [],
    }
    this.threads.set(id, thread)
    if (exchange) {
      const question = this.addMessage(thread, "user", exchange.question)
      const run = this.addRun(thread, String(question.id), "succeeded")
      this.addMessage(thread, "assistant", exchange.answer, run.id)
    }
    return thread
  }

  /** The next request to a route waits for the gate, or answers with the error. */
  hold(route: Route, hold: Hold): void {
    this.holds.set(route, [...(this.holds.get(route) ?? []), hold])
  }

  thread(id: string): FakeThread {
    const thread = this.threads.get(id)
    if (!thread) throw new Error(`No thread ${id}.`)
    return thread
  }

  /** The turn running in a thread. */
  activeRun(threadId: string): FakeRun {
    const thread = this.thread(threadId)
    const run = thread.runs.find((candidate) => candidate.id === thread.record.activeRunId)
    if (!run) throw new Error(`No turn runs in ${threadId}.`)
    return run
  }

  /** The sockets subscribed to a turn, each opened if it has not been yet. */
  socketsFor(runId: string): FakeSocket[] {
    for (const socket of sockets) {
      if (socket.readyState === FakeSocket.CONNECTING) {
        socket.readyState = FakeSocket.OPEN
        socket.onopen?.()
      }
    }
    return sockets.filter(
      (socket) =>
        socket.readyState === FakeSocket.OPEN &&
        socket.sent.some((sent) => sent.includes(`"runId":"${runId}"`))
    )
  }

  /** Plays one event of a turn on every socket subscribed to it, as the server does. */
  emit(runId: string, event: Json): void {
    const subscribed = this.socketsFor(runId)
    if (subscribed.length === 0) throw new Error(`No socket is subscribed to ${runId}.`)
    const { threadId } = this.findRun(runId)
    const data = JSON.stringify({
      type: "record",
      record: {
        streamId: `agents.runs.${runId}`,
        cursor: `c${++this.cursors}`,
        publishedAt: AT,
        payload: {
          schemaVersion: 1,
          projectId: "proj",
          runId,
          threadId,
          attempt: 1,
          occurredAt: AT,
          ...event,
        },
      },
    })
    for (const socket of subscribed) socket.onmessage?.({ data })
  }

  /** What the API sends a socket that subscribes to a turn: the run as it stands. */
  sendSnapshot(socket: FakeSocket, runId: string): void {
    if (socket.readyState !== FakeSocket.OPEN) return
    const run = this.findRun(runId)
    socket.onmessage?.({ data: JSON.stringify({ type: "run.snapshot", run: { ...run } }) })
  }

  /** The turn starts and streams the first words of its answer. */
  startAnswer(runId: string, words: string): void {
    const run = this.findRun(runId)
    run.status = "running"
    this.emit(runId, { type: "agent.run.started" })
    this.emit(runId, { type: "agent.ui.chunk", chunkIndex: 0, chunk: { type: "start-step" } })
    this.emit(runId, {
      type: "agent.ui.chunk",
      chunkIndex: 1,
      chunk: { type: "text-start", id: "t1" },
    })
    this.emit(runId, {
      type: "agent.ui.chunk",
      chunkIndex: 2,
      chunk: { type: "text-delta", id: "t1", delta: words },
    })
  }

  /** The turn saves its answer and ends, as the worker does: durable first, then the events. */
  finishAnswer(runId: string, answer: string): void {
    const run = this.findRun(runId)
    const thread = this.thread(run.threadId)
    const message = this.addMessage(thread, "assistant", answer, runId)
    this.endRun(run, "succeeded")
    this.emit(runId, {
      type: "agent.ui.chunk",
      chunkIndex: 3,
      chunk: { type: "text-end", id: "t1" },
    })
    this.emit(runId, { type: "agent.message.finalized", messageId: message.id })
    this.emit(runId, { type: "agent.run.finished", status: "succeeded", finishReason: "stop" })
  }

  /** The turn fails before it answers. */
  failRun(runId: string): void {
    const run = this.findRun(runId)
    const error = {
      code: "agent.execution_failed",
      message: "The model provider is unavailable.",
      // As the error catalog defines it: the client drops a failure that says otherwise.
      retryable: false,
      at: AT,
    }
    this.endRun(run, "failed", error)
    this.emit(runId, { type: "agent.run.finished", status: "failed", error })
  }

  /** The turn fails partway: what it wrote is saved, and the reader may ask it to go on. */
  failMidAnswer(runId: string, partial: string): void {
    const run = this.findRun(runId)
    const thread = this.thread(run.threadId)
    const saved = this.addMessage(thread, "assistant", partial, runId)
    const error = {
      code: "agent.execution_failed",
      message: "The model provider is unavailable.",
      retryable: false,
      at: AT,
    }
    this.endRun(run, "failed", error)
    this.emit(runId, { type: "agent.message.finalized", messageId: saved.id })
    this.emit(runId, { type: "agent.run.finished", status: "failed", error })
  }

  /** The stopped turn winds down, as the worker ends it after a cancel. */
  endCancelled(runId: string): void {
    const run = this.findRun(runId)
    this.endRun(run, "cancelled")
    this.emit(runId, { type: "agent.run.finished", status: "cancelled" })
  }

  /** The running turn reads what waits in its inbox at its next step. */
  readInbox(runId: string): void {
    const run = this.findRun(runId)
    const thread = this.thread(run.threadId)
    const steers = thread.inbox.filter((item) => item.mode === "steer")
    thread.inbox = thread.inbox.filter((item) => item.mode !== "steer")
    for (const item of steers) {
      thread.messages.push(
        message(
          thread,
          String(item.messageId),
          "user",
          textOf(item),
          null,
          thread.messages.length + 1
        )
      )
    }
    this.emit(runId, {
      type: "agent.inbox.read",
      messages: steers.map((item) => ({
        id: item.messageId,
        authorPrincipal: DANA,
        parts: item.parts,
        createdAt: AT,
      })),
    })
  }

  private findRun(runId: string): FakeRun {
    for (const thread of this.threads.values()) {
      const run = thread.runs.find((candidate) => candidate.id === runId)
      if (run) return run
    }
    throw new Error(`No turn ${runId}.`)
  }

  private endRun(run: FakeRun, status: FakeRun["status"], error?: Json): void {
    run.status = status
    run.completedAt = AT
    if (status === "succeeded") run.finishReason = "stop"
    if (error) run.error = error
    const thread = this.thread(run.threadId)
    if (thread.record.activeRunId === run.id) thread.record.activeRunId = null
  }

  private addMessage(
    thread: FakeThread,
    role: "user" | "assistant",
    text: string,
    runId: string | null = null
  ): Json {
    const saved = message(
      thread,
      `msg_${++this.ids}`,
      role,
      text,
      runId,
      thread.messages.length + 1
    )
    thread.messages.push(saved)
    thread.record.messageCount = thread.messages.length
    return saved
  }

  private addRun(thread: FakeThread, triggerMessageId: string, status: FakeRun["status"]): FakeRun {
    const id = `run_${++this.ids}`
    const run: FakeRun = {
      id,
      projectId: "proj",
      kind: "conversation",
      threadId: String(thread.record.id),
      triggerMessageId,
      status,
      attempt: 1,
      streamId: `agents.runs.${id}`,
      requestedBy: DANA,
      createdAt: AT,
    }
    thread.runs.unshift(run)
    if (status === "queued" || status === "running") thread.record.activeRunId = id
    return run
  }

  private async answerHold(route: Route): Promise<Response | null> {
    const queue = this.holds.get(route)
    const hold = queue?.shift()
    if (!hold) return null
    await hold.gate
    if (hold.status === undefined) return null
    return Response.json(
      { error: "Refused by the test", code: hold.code ?? "internal_error" },
      { status: hold.status }
    )
  }

  private async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const path = url.pathname
    const method = request.method
    const text = method === "GET" ? "" : await request.text()
    const body = text ? (JSON.parse(text) as Json) : undefined
    this.requests.push({ method, path, body })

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
      return Response.json({ approvalMode: "auto", approvalModeSource: "fallback" })
    }
    if (path === "/api/agent-approvals" || /\/approvals$/.test(path)) {
      return Response.json({ approvals: [], hasMore: false, total: 0 })
    }
    if (path === "/api/object-types") return Response.json([])
    if (path === "/api/agent-threads" && method === "POST") {
      const refused = await this.answerHold("createThread")
      if (refused) return refused
      const id = `thr_${++this.ids}`
      const created = this.seedThread(id, String(body?.title ?? "New conversation"))
      return Response.json({ thread: created.record }, { status: 201 })
    }
    if (path === "/api/agent-threads") {
      const threads = [...this.threads.values()].map((thread) => thread.record)
      return Response.json({ threads, hasMore: false, total: threads.length })
    }

    const [, threadId, part] = path.match(/^\/api\/agent-threads\/([^/]+)(?:\/(.+))?$/) ?? []
    const thread = threadId ? this.threads.get(threadId) : undefined
    if (!thread) return Response.json({ error: "Not found" }, { status: 404 })

    if (part === undefined) {
      const refused = await this.answerHold("thread")
      return refused ?? Response.json(thread.record)
    }
    if (part === "messages" && method === "POST") {
      const refused = await this.answerHold("postMessage")
      if (refused) return refused
      return this.postMessage(thread, body ?? {})
    }
    if (part === "messages") {
      // Read when asked, answered when the gate opens: what the thread held when it was read.
      const messages = [...thread.messages]
      const refused = await this.answerHold("messages")
      return (
        refused ??
        Response.json({
          messages,
          authors: [{ ...DANA, displayName: "Dana Reyes" }],
          hasMore: false,
          total: messages.length,
        })
      )
    }
    if (part === "runs") {
      const runs = thread.runs.map((run) => ({ ...run }))
      const refused = await this.answerHold("runs")
      return refused ?? Response.json({ runs, hasMore: false, total: runs.length })
    }
    if (part === "inbox") {
      const items = [...thread.inbox]
      const refused = await this.answerHold("inbox")
      return refused ?? Response.json({ items })
    }
    const withdrawn = part?.match(/^inbox\/([^/]+)$/)
    if (withdrawn && method === "PATCH") {
      const refused = await this.answerHold("move")
      if (refused) return refused
      const item = thread.inbox.find((candidate) => candidate.id === withdrawn[1])
      if (!item) return Response.json({ error: "Gone", code: "invalid_state" }, { status: 409 })
      if (body?.delivery) item.mode = body.delivery
      if (body?.immediate === true) item.immediate = true
      return Response.json({ item })
    }
    if (withdrawn && method === "DELETE") {
      const refused = await this.answerHold("withdraw")
      if (refused) return refused
      thread.inbox = thread.inbox.filter((item) => item.id !== withdrawn[1])
      return new Response(null, { status: 204 })
    }
    if (part === "cancel" && method === "POST") {
      const refused = await this.answerHold("cancel")
      if (refused) return refused
      const run = thread.runs.find((candidate) => candidate.id === body?.runId)
      if (!run) return Response.json({ error: "No such turn" }, { status: 404 })
      return Response.json({ run }, { status: 202 })
    }
    const retried = part?.match(/^runs\/([^/]+)\/retry$/)
    if (retried && method === "POST") {
      const refused = await this.answerHold("retry")
      if (refused) return refused
      const failed = thread.runs.find((candidate) => candidate.id === retried[1])
      if (!failed) return Response.json({ error: "No such turn" }, { status: 404 })
      const run = this.addRun(thread, failed.triggerMessageId, "queued")
      return Response.json({ run }, { status: 202 })
    }
    if (part === "context") return Response.json({ error: "Not measured" }, { status: 404 })
    return Response.json({ error: "Not found" }, { status: 404 })
  }

  private postMessage(thread: FakeThread, body: Json): Response {
    const delivery = body.delivery
    const running = thread.record.activeRunId !== null
    if (body.continue === true) {
      const last = thread.runs[0]
      const run = this.addRun(thread, last?.triggerMessageId ?? "", "queued")
      return Response.json({ run }, { status: 202 })
    }
    if (running && (delivery === "steer" || delivery === "queue")) {
      const item = {
        id: `inb_${++this.ids}`,
        projectId: "proj",
        threadId: thread.record.id,
        messageId: `msg_${++this.ids}`,
        seq: thread.inbox.length + 1,
        authorPrincipal: DANA,
        mode: delivery,
        parts: [{ type: "text", text: String(body.text ?? "") }],
        immediate: false,
        createdAt: AT,
        updatedAt: AT,
      }
      thread.inbox.push(item)
      return Response.json({ item }, { status: 202 })
    }
    const saved = this.addMessage(thread, "user", String(body.text ?? ""))
    const run = this.addRun(thread, String(saved.id), "queued")
    return Response.json({ run }, { status: 202 })
  }
}

function threadRecord(id: string, title: string): Json {
  return {
    id,
    projectId: "proj",
    kind: "conversation",
    ownerPrincipal: DANA,
    owner: { ...DANA, displayName: "Dana Reyes" },
    participants: [],
    title,
    status: "active",
    messageCount: 0,
    activeRunId: null,
    createdAt: AT,
    updatedAt: AT,
    approvalMode: "auto",
    approvalModeSource: "fallback",
  }
}

function message(
  thread: FakeThread,
  id: string,
  role: "user" | "assistant",
  text: string,
  runId: string | null,
  seq: number
): Json {
  return {
    id,
    projectId: "proj",
    threadId: thread.record.id,
    runId,
    role,
    ...(role === "user" ? { authorPrincipal: DANA } : {}),
    seq,
    createdAt: AT,
    annotations: [],
    contentVersion: 1,
    parts: [{ type: "text", text }],
  }
}

function textOf(item: Json): string {
  const parts = item.parts as { type: string; text?: string }[]
  return parts.map((part) => part.text ?? "").join("")
}
