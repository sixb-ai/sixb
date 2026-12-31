import { randomUUID } from "node:crypto"
import type { FileRef } from "../blob-storage/types"
import type { LanguageModel, LanguageModelStreamEvent } from "../models"
import type {
  AgentRunRecord,
  AgentThreadComputer,
  ConversationAgentRunRecord,
  SubagentRunRecord,
} from "../storage/agents"
import { AgentToolPublicError } from "./errors"
import { AgentExecutionLostError } from "./run-fence"
import type { AgentRunSession } from "./run-session"
import {
  requestBytes,
  requestResult,
  requestStream,
  type SendRequest,
  ServerConnectionLostError,
  type ServerRequest,
} from "./run-session-request"
import type { ClaimedAgentRun } from "./run-session-serve"
import {
  AGENT_RUN_STOPPED_HEADER,
  agentRunSessionPath,
  decodeWireError,
  decodeWireValue,
  encodeWireValue,
  type WireError,
} from "./run-session-wire"
import type { StreamSink } from "./run-stream"

// A run's session as a runner reaches it over HTTP: the same operations as the in-process session,
// each one request with the runner token its claim returned (see serveAgentRunSession). The runner
// holds no storage, broker or project: a cancel reaches it at its lease renewals, which it makes
// itself. Its sandbox gets the run token instead, which never reaches this session.
//
// A request whose connection is lost is made again (run-session-request.ts), so every operation is
// safe to repeat on the server, but for the few that act: those are made again only when nothing
// of them arrived.

/** How live records go up: gathered for this long, then sent together. */
const EVENT_BATCH_MS = 100

/** Heartbeats a connection may miss before it counts as lost. */
const MISSED_HEARTBEATS = 3

/** How long a claim, whose server has not said how often it beats, waits for its answer. */
const CLAIM_SILENCE_MS = 30_000

/** How long a lease renewal waits: the next one tries again, on a connection of its own. */
const RENEWAL_SILENCE_MS = 10_000

export interface HttpAgentRunSessionInput<TRun extends AgentRunRecord> {
  /** The API's origin, such as `https://api.example.com`. */
  readonly apiUrl: string
  /** The runner token its claim returned, which every request carries. */
  readonly runnerToken: string
  /** The run as its claim left it. */
  readonly run: TRun
  /** How often the server says a connection is alive, as its claim answered; never when absent. */
  readonly heartbeatMs?: number
  /** Sends a request; defaults to `fetch`. */
  readonly fetch?: SendRequest
}

export function createHttpAgentRunSession<TRun extends AgentRunRecord>(
  input: HttpAgentRunSessionInput<TRun>
): AgentRunSession<TRun> {
  const { run } = input
  const executionToken = run.execution?.token
  if (!executionToken) {
    throw new Error(`[Sixb] Agent run '${run.id}' has no execution token, so it was never claimed.`)
  }
  const cancelled = new AbortController()
  // A cancel recorded before the claim: the run stops before it starts.
  if (run.cancelRequestedAt) cancelled.abort()

  const send: SendRequest = async (request) => {
    const response = await (input.fetch ?? fetch)(request)
    // The run was stopped: this runner hears it now rather than at its next renewal.
    if (response.headers.has(AGENT_RUN_STOPPED_HEADER)) cancelled.abort()
    return response
  }
  const silenceMs =
    input.heartbeatMs === undefined ? undefined : input.heartbeatMs * MISSED_HEARTBEATS
  const operation = (
    name: string,
    request: Partial<ServerRequest> & { readonly query?: URLSearchParams } = {}
  ): ServerRequest => {
    const { query, ...rest } = request
    const url = new URL(agentRunSessionPath(run.id, name), input.apiUrl)
    if (query) url.search = query.toString()
    return {
      url,
      method: "POST",
      ...(silenceMs === undefined ? {} : { silenceMs }),
      ...rest,
      headers: {
        authorization: `Bearer ${input.runnerToken}`,
        ...(typeof rest.body === "string" ? { "content-type": "application/json" } : {}),
      },
    }
  }
  const call = <T>(
    name: string,
    args: readonly unknown[] = [],
    options: Pick<ServerRequest, "signal" | "repeat" | "silenceMs"> & {
      /** Live records that go before it. */
      readonly events?: readonly LiveRecord[]
    } = {}
  ): Promise<T> => {
    const { events, ...request } = options
    const body = encodeWireValue({ args, ...(events?.length ? { events } : {}) })
    return requestResult<T>(send, operation(name, { body, ...request }))
  }

  /** What must not run twice: a lost answer is told, for whoever called to see what it did. */
  const callOnce = async <T>(
    name: string,
    args: readonly unknown[],
    what: string,
    signal?: AbortSignal
  ): Promise<T> => {
    try {
      return await call<T>(name, args, { repeat: "unopened", ...(signal ? { signal } : {}) })
    } catch (error) {
      if (!(error instanceof ServerConnectionLostError)) throw error
      throw new AgentToolPublicError(
        `[Sixb] The connection was lost before ${what} answered: it may have gone through. Check before doing it again.`,
        { cause: error }
      )
    }
  }

  const models = new Map<string, Promise<Omit<LanguageModel, "stream">>>()
  const live = batchedEvents(async (events) => {
    try {
      await call("events", [], { events })
    } catch (error) {
      // A stopped run's live records are refused: its end is the record.
      if (cancelled.signal.aborted) return
      console.error(`[Sixb] Live records of agent run '${run.id}' could not be sent.`, error)
    }
  })

  const session: AgentRunSession = {
    run,
    executionToken,
    cancelled: cancelled.signal,
    models: {
      async language(ref, options) {
        const key = `${ref.provider}/${ref.modelId}`
        let described = models.get(key)
        if (!described) {
          described = call<Omit<LanguageModel, "stream">>("models.describe", [ref])
          described.catch(() => models.delete(key))
          models.set(key, described)
        }

        return {
          ...(await described),
          async stream({ signal, ...modelCall }) {
            const body = encodeWireValue({
              ref,
              call: modelCall,
              // A tool's own call: the server keeps no measure of the tokenizer from it.
              ...(options?.measures === false ? { measures: false } : {}),
            })
            const stream = await requestStream(send, operation("models.stream", { body, signal }))
            return { events: modelEvents(stream) }
          },
        }
      },
      // The server searches, with the project's key, and records the call against the run.
      webSearch: (request, signal) => call("models.webSearch", [request], { signal }),
    },
    events: live.sink,
    heldCalls: {
      holdsRun: () => call("heldCalls.holdsRun"),
      pausesAfterStep: () => call("heldCalls.pausesAfterStep"),
    },
    inbox: {
      // What streamed before the step reaches the server first: the read lands after it.
      takeSteers: (step) => live.before((events) => call("inbox.takeSteers", [step], { events })),
    },
    children: {
      get: (runId) => call("children.get", [runId]),
      getMany: (runIds) => call("children.getMany", [runIds]),
      inConversation: (filter) => call("children.inConversation", [filter]),
      threadRuns: (threadId) => call("children.threadRuns", [threadId]),
      approvals: (runId) => call("children.approvals", [runId]),
      holdsRun: (runId) => call("children.holdsRun", [runId]),
      awaitingApproval: (runIds) => call("children.awaitingApproval", [runIds]),
      activeCount: () => call("children.activeCount"),
      spawn: (draft) => call("children.spawn", [draft]),
      clearAttempt: (attempt) => call("children.clearAttempt", [attempt]),
      cancel: (runId) => call("children.cancel", [runId]),
      fail: (runId, error) => call("children.fail", [runId, error]),
    },
    async renewLease(leaseExpiresAt) {
      try {
        const renewed = await call<{ readonly cancelled: boolean }>(
          "renewLease",
          [leaseExpiresAt],
          { repeat: "never", silenceMs: RENEWAL_SILENCE_MS }
        )
        if (renewed.cancelled) cancelled.abort()
      } catch (error) {
        // Ended or taken over: this runner stops now, as an in-process one does.
        if (error instanceof AgentExecutionLostError) cancelled.abort(error)
        throw error
      }
    },
    saveWork: (steps) => call("saveWork", [steps]),
    async finish(outcome, messages) {
      // What it streamed goes first; the server announces the end it records.
      const finished = await live.before((events) =>
        call<AgentRunRecord>("finish", [outcome, messages], { events })
      )
      live.end()
      return finished
    },
    assertOwned: () => call("assertOwned"),
    plan: () => call("plan"),
    memory: (memory) => call("memory", [memory]),
    context: () => call("context"),
    checkpoint: (checkpoint) => call("checkpoint", [checkpoint]),
    workspace: {
      async transition() {
        throw new Error(
          `[Sixb] Agent run '${run.id}' reaches its project over HTTP: only a runner in the worker moves a persistent workspace.`
        )
      },
    },
    threads: {
      message: (messageId) => call("threads.message", [messageId]),
      messages: (query) => call("threads.messages", [query]),
    },
    callTool: (toolCall, { signal, ...options }) =>
      callOnce("callTool", [toolCall, options], `'${toolCall.toolName}'`, signal),
    files: {
      async put(file) {
        const body = new Uint8Array(await new Response(file.body as BodyInit).arrayBuffer())
        const query = new URLSearchParams()
        if (file.fileName !== undefined) query.set("fileName", file.fileName)
        if (file.mediaType !== undefined) query.set("mediaType", file.mediaType)
        if (file.logicalPath !== undefined) query.set("logicalPath", file.logicalPath)
        if (file.expectedSizeBytes !== undefined) query.set("size", String(file.expectedSizeBytes))
        return requestResult<FileRef>(
          send,
          operation("files.put", {
            body,
            query,
            ...(file.signal === undefined ? {} : { signal: file.signal }),
          })
        )
      },
      async open(blobId) {
        const query = new URLSearchParams({ blobId })
        const bytes = await requestBytes(send, operation("files.open", { method: "GET", query }))
        return new Blob([bytes]).stream()
      },
      stat: (blobId) => call("files.stat", [blobId]),
    },
    authorization() {
      throw new Error(
        `[Sixb] Agent run '${run.id}' reaches its project over HTTP: its runner holds no authority of its own.`
      )
    },
    async close() {
      await live.flush()
    },
  }
  return session as AgentRunSession<TRun>
}

/**
 * Claim a queued conversation turn as its requester, with their signed-in session (`authorization`,
 * such as `Bearer <session token>` from the CLI's sign-in: the route refuses access tokens), and
 * open its session. Null when the run ended or another runner holds it; refused when its runner
 * stopped, which ended it interrupted.
 */
export async function claimAgentRunOverHttp(input: {
  readonly apiUrl: string
  readonly runId: string
  readonly authorization: string
  readonly leaseExpiresAt: string
  /**
   * The computer claiming it, and its folder: a computer's turn runs only there, where its thread
   * runs.
   */
  readonly computer?: AgentThreadComputer
  readonly fetch?: SendRequest
}): Promise<AgentRunSession<ConversationAgentRunRecord> | null> {
  const claimed = await requestResult<ClaimedAgentRun<ConversationAgentRunRecord> | null>(
    input.fetch ?? fetch,
    {
      url: new URL(`/api/agent-runs/${encodeURIComponent(input.runId)}/claim`, input.apiUrl),
      method: "POST",
      headers: { authorization: input.authorization, "content-type": "application/json" },
      body: encodeWireValue({
        claimId: randomUUID(),
        leaseExpiresAt: input.leaseExpiresAt,
        ...(input.computer === undefined ? {} : { computer: input.computer }),
      }),
      silenceMs: CLAIM_SILENCE_MS,
    }
  )
  return claimed && createHttpAgentRunSession({ ...input, ...claimed })
}

/**
 * Claim a child of a turn this runner runs, with the turn's runner token: the runner runs its
 * turns' children itself. Null when the child ended or another runner holds it.
 */
export async function claimAgentRunChildOverHttp(
  turn: HttpAgentRunSessionInput<ConversationAgentRunRecord>,
  input: {
    readonly childRunId: string
    readonly leaseExpiresAt: string
    /** Names the claim, the same each time it is made again: an answer lost is then heard. */
    readonly claimId: string
    /** Stops asking: the turn ended meanwhile. */
    readonly signal?: AbortSignal
  }
): Promise<AgentRunSession<SubagentRunRecord> | null> {
  const claimed = await requestResult<ClaimedAgentRun<SubagentRunRecord> | null>(
    turn.fetch ?? fetch,
    {
      url: new URL(agentRunSessionPath(turn.run.id, "children.claim"), turn.apiUrl),
      method: "POST",
      headers: {
        authorization: `Bearer ${turn.runnerToken}`,
        "content-type": "application/json",
      },
      body: encodeWireValue({ args: [input.childRunId, input.leaseExpiresAt, input.claimId] }),
      silenceMs: CLAIM_SILENCE_MS,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }
  )
  return (
    claimed &&
    createHttpAgentRunSession({
      apiUrl: turn.apiUrl,
      ...claimed,
      ...(turn.fetch === undefined ? {} : { fetch: turn.fetch }),
    })
  )
}

/** The provider's events, as the server streams them: one JSON line each. */
async function* modelEvents(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<LanguageModelStreamEvent> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffered += decoder.decode(value, { stream: true })
      let newline = buffered.indexOf("\n")
      while (newline >= 0) {
        const line = buffered.slice(0, newline)
        buffered = buffered.slice(newline + 1)
        if (line) {
          const decoded = decodeWireValue(line) as {
            readonly event?: LanguageModelStreamEvent
            readonly error?: WireError
          }
          if (decoded.error) throw decodeWireError(decoded.error)
          if (decoded.event) yield decoded.event
        }
        newline = buffered.indexOf("\n")
      }
    }
  } finally {
    // A reader that stops early closes the request, and the server reports the call unfinished.
    await reader.cancel().catch(() => {})
  }
}

/** A live record as it crosses: the sink's method, and its input. */
interface LiveRecord {
  readonly method: string
  readonly input: unknown
}

/**
 * A sink that sends its records in batches: each method returns once its record is queued, as
 * live records are best effort. `before` makes a request that carries those still queued, for what
 * it does to come after them. One goes up at a time, so none overtakes another.
 */
function batchedEvents(deliver: (batch: readonly LiveRecord[]) => Promise<void>): {
  readonly sink: StreamSink
  flush(): Promise<void>
  before<T>(request: (batch: readonly LiveRecord[]) => Promise<T>): Promise<T>
  end(): void
} {
  let queued: LiveRecord[] = []
  // Once the run ended, its token reaches nothing: the server announced the end.
  let ended = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let sending: Promise<unknown> = Promise.resolve()
  const unqueue = () => {
    clearTimeout(timer)
    timer = undefined
    const batch = queued
    queued = []
    return batch
  }
  const before = <T>(request: (batch: readonly LiveRecord[]) => Promise<T>): Promise<T> => {
    const batch = unqueue()
    const answered = sending.then(() => request(batch))
    // Its caller hears it fail; what comes after still goes.
    sending = answered.catch(() => {})
    return answered
  }
  const flush = async () => {
    if (queued.length > 0) await before(deliver)
    else await sending
  }
  const enqueue = (method: string) => async (record: unknown) => {
    if (ended) return
    queued.push({ method, input: record })
    timer ??= setTimeout(() => void flush(), EVENT_BATCH_MS)
  }
  return {
    sink: {
      publishStarted: enqueue("publishStarted"),
      publishCompactionStarted: enqueue("publishCompactionStarted"),
      publishCompactionCompleted: enqueue("publishCompactionCompleted"),
      publishCompactionFailed: enqueue("publishCompactionFailed"),
      publishUiChunk: enqueue("publishUiChunk"),
      // The server says what a step read, as it claims it (see inbox.takeSteers).
      publishInboxRead: async () => {},
      publishMessageFinalized: enqueue("publishMessageFinalized"),
      async publishRunFinished(record) {
        await enqueue("publishRunFinished")(record)
        await flush()
      },
    },
    flush,
    before,
    end() {
      ended = true
      unqueue()
    },
  }
}
