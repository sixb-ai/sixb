import { randomUUID } from "node:crypto"
import { captureSixbFailure, createSixbError, withFailureMessage } from "../errors/internal"
import type { LanguageModelRequest } from "../models/language-model"
import type { ModelMessage } from "../models/messages"
import {
  AGENT_RUN_FAILURE_CODES,
  type AgentRunRecord,
  type AgentThreadPlace,
  type AppendAgentMessageInput,
  type SaveAgentRunStepWork,
} from "../storage/agents"
import { RUN_LEASE_MS } from "../storage/run-claim"
import { agentRunClaimExecutionToken, createAgentRunExecutionToken } from "./ids"
import { AGENT_INLINE_IMAGE_LIMITS } from "./inline-images"
import type { AgentMessagePart } from "./message"
import {
  AgentExecutionLostError,
  AgentRunRefusedError,
  isTerminalOrExecutionGone,
} from "./run-fence"
import { agentRunLeaseLapsed, endInterruptedAgentRun } from "./run-liveness"
import {
  type AgentRunSession,
  type AgentRunSessionHost,
  claimAgentRun,
  finishAndAnnounce,
  finishWithSavedWork,
  openAgentRunSession,
} from "./run-session"
import { JSON_LINES, SESSION_HEARTBEAT_MS, withHeartbeats } from "./run-session-heartbeat"
import {
  AGENT_RUN_STOPPED_HEADER,
  decodeWireValue,
  encodeModelCallError,
  encodeWireError,
  encodeWireValue,
  parseAgentRunSessionPath,
  wireErrorStatus,
} from "./run-session-wire"
import { agentRunnerTokenRunId, createAgentRunnerToken, isValidAgentRunnerToken } from "./run-token"
import { isAgentToolOutputFile } from "./tool-files"

// The server side of a session a runner reaches over HTTP. Each request names the run and carries
// its runner token, issued under the run's current execution: the request opens the run's session,
// runs one operation of it, and closes it. Every operation is the in-process session's own, so
// what it checks, fences and records is the same wherever the runner is.
//
// The run token its sandbox's commands call the API with never reaches it: they would finish the
// run, write its messages and call its models as its runner.

/**
 * The most a runner sends its run's session in one request. The largest is a model call: up to
 * `AGENT_INLINE_IMAGE_LIMITS.maxBytes` (16 MiB) of encoded images, and text up to the model's
 * window, which 2,000,000 tokens at about 5 bytes each (OpenAI's tokenizer measures 4.4 to 4.7)
 * bring to 10 MB, doubled for the wire's JSON escaping: about 36 MiB, so 40 MiB. A run's end,
 * which carries the steps it kept, and a file it stores (25 MiB at most) fit within it too.
 */
export const AGENT_RUN_SESSION_BODY_MAX_BYTES =
  AGENT_INLINE_IMAGE_LIMITS.maxBytes + 24 * 1024 * 1024

/** A session request, its body read. */
interface SessionRequest {
  readonly operation: string
  readonly method: string
  readonly url: URL
  readonly body: Uint8Array<ArrayBuffer>
  /** Aborts once the runner leaves. */
  readonly signal: AbortSignal
}

type Operation = (
  session: AgentRunSession,
  args: readonly unknown[],
  signal: AbortSignal
) => unknown

/**
 * The session's operations a runner calls, by name; nothing else is reachable. Neither
 * `authorization` nor `workspace` is: only a runner in the worker's process binds the project or
 * moves a persistent workspace.
 */
const OPERATIONS: Readonly<Record<string, Operation>> = {
  plan: (session) => session.plan(),
  memory: (session, [input]) => session.memory(input as { asOf: Date }),
  context: (session) => session.context(),
  checkpoint: (session, [input]) =>
    session.checkpoint(input as Parameters<AgentRunSession["checkpoint"]>[0]),
  saveWork: (session, [steps]) =>
    session.saveWork(
      (steps as readonly SaveAgentRunStepWork[]).map(({ step, messages, ended }) => ({
        step,
        ended,
        messages: ownMessages(session.run, messages),
      }))
    ),
  // Its runner token reaches nothing once the run ended: the server announces the end.
  finish: (session, [outcome, messages]) =>
    finishAndAnnounce(
      session,
      outcome as Parameters<AgentRunSession["finish"]>[0],
      ownMessages(session.run, (messages ?? []) as readonly AppendAgentMessageInput[])
    ),
  assertOwned: (session) => session.assertOwned(),
  renewLease: (session, [leaseExpiresAt]) => renew(session, grantedLease(leaseExpiresAt as string)),
  "heldCalls.holdsRun": (session) => session.heldCalls.holdsRun(),
  "heldCalls.pausesAfterStep": (session) => session.heldCalls.pausesAfterStep(),
  "inbox.takeSteers": (session, [input]) =>
    session.inbox.takeSteers(input as Parameters<AgentRunSession["inbox"]["takeSteers"]>[0]),
  "children.get": (session, [runId]) => session.children.get(runId as string),
  "children.getMany": (session, [runIds]) => session.children.getMany(runIds as string[]),
  "children.inConversation": (session, [input]) =>
    session.children.inConversation(
      input as Parameters<AgentRunSession["children"]["inConversation"]>[0]
    ),
  "children.threadRuns": (session, [threadId]) => session.children.threadRuns(threadId as string),
  "children.approvals": (session, [runId]) => session.children.approvals(runId as string),
  "children.holdsRun": (session, [runId]) => session.children.holdsRun(runId as string),
  "children.awaitingApproval": (session, [runIds]) =>
    session.children.awaitingApproval(runIds as string[]),
  "children.activeCount": (session) => session.children.activeCount(),
  "children.spawn": (session, [draft]) =>
    session.children.spawn(draft as Parameters<AgentRunSession["children"]["spawn"]>[0]),
  "children.clearAttempt": (session, [input]) =>
    session.children.clearAttempt(
      input as Parameters<AgentRunSession["children"]["clearAttempt"]>[0]
    ),
  "children.cancel": (session, [runId]) => session.children.cancel(runId as string),
  "children.fail": (session, args) =>
    session.children.fail(...(args as Parameters<AgentRunSession["children"]["fail"]>)),
  "threads.message": (session, [messageId]) => session.threads.message(messageId as string),
  "threads.messages": (session, [input]) =>
    session.threads.messages(input as Parameters<AgentRunSession["threads"]["messages"]>[0]),
  // It only carries live records, as any operation may.
  events: () => null,
  callTool: (session, [call, options], signal) =>
    session.callTool(call as Parameters<AgentRunSession["callTool"]>[0], {
      ...((options ?? {}) as { maxFileBytes?: number; contextDirectory?: string }),
      signal,
    }),
  "models.describe": async (session, [ref]) => {
    const model = await session.models.language(
      ref as Parameters<AgentRunSession["models"]["language"]>[0]
    )
    const { providerId, modelId, definition, rateCard, defaultReasoning, maxOutputTokens } = model
    return { providerId, modelId, definition, rateCard, defaultReasoning, maxOutputTokens }
  },
  "models.webSearch": (session, [request], signal) =>
    session.models.webSearch(
      request as Parameters<AgentRunSession["models"]["webSearch"]>[0],
      signal
    ),
  "files.stat": (session, [blobId]) => session.files.stat(blobId as string),
}

/**
 * Answer a request a runner sends its run's session. Returns null for a path that is none of the
 * session's, for the host to route as it would.
 *
 * The session reads the body itself, within {@link AGENT_RUN_SESSION_BODY_MAX_BYTES}, once the
 * runner is admitted: a host that caps request bodies for everyone else lifts its cap then, in
 * `admitted`.
 */
export async function serveAgentRunSession(
  host: AgentRunSessionHost,
  request: Request,
  options: { readonly admitted?: () => void } = {}
): Promise<Response | null> {
  const target = parseAgentRunSessionPath(new URL(request.url).pathname)
  if (!target) return null

  const admitted = await admitRunner(host, request, target.runId)
  if (admitted instanceof Response) return admitted
  options.admitted?.()
  const { operation } = target
  const stopping = await stopRecorded(host, admitted)

  // Once a Stop is recorded, its runner only ends the run, keeping what it wrote: nothing more
  // runs, writes or bills. Its lease is not renewed either, so the sweep ends a runner that ignores
  // the Stop. Every answer says so, for the runner to stop at once.
  let response: Response
  if (stopping && operation === "renewLease") {
    response = json({ result: { cancelled: true } })
  } else if (stopping && !STOPPING_OPERATIONS.has(operation)) {
    response = stopped(admitted)
  } else {
    response = await serveOperation(host, admitted, operation, request)
  }
  if (stopping) response.headers.set(AGENT_RUN_STOPPED_HEADER, "true")
  return response
}

/**
 * What a stopped run's runner still needs besides `renewLease`: the reads between a model step and
 * its end, which decide whether it pauses and wait for its children, then the end itself.
 */
const STOPPING_OPERATIONS = new Set([
  "heldCalls.holdsRun",
  "heldCalls.pausesAfterStep",
  "children.getMany",
  "children.activeCount",
  "finish",
])

/**
 * One operation of the run's session. The answer starts, with its heartbeats, once the body is
 * read: a proxy may drop the rest of a body its server already answers.
 */
async function serveOperation(
  host: AgentRunSessionHost,
  admitted: AgentRunRecord,
  operation: string,
  request: Request
): Promise<Response> {
  let body: Uint8Array<ArrayBuffer>
  try {
    body = await readBody(request)
  } catch (error) {
    if (error instanceof SessionBodyTooLargeError) return failTooLarge(host, admitted, operation)
    throw error
  }

  const left = new AbortController()
  const answer = runOperation(host, admitted, {
    operation,
    method: request.method,
    url: new URL(request.url),
    body,
    signal: AbortSignal.any([request.signal, left.signal]),
  })
  // A file's bytes have no room for one.
  if (operation === "files.open") return answer
  return withHeartbeats(answer, (reason) => left.abort(reason))
}

async function runOperation(
  host: AgentRunSessionHost,
  admitted: AgentRunRecord,
  request: SessionRequest
): Promise<Response> {
  const { operation } = request
  // A child's session hears its parent's cancel too, as the runner's own claim does.
  const session = await openAgentRunSession(
    host,
    admitted,
    admitted.kind === "subagent" ? [admitted.parentRunId] : []
  )
  let streaming = false
  try {
    if (operation === "models.stream") {
      streaming = true
      return await streamModelCall(session, request)
    }
    if (operation === "files.put") return await putFile(session, request)
    if (operation === "files.open") return await openFile(session, request)
    if (operation === "children.claim") return await claimChild(host, session, request)

    const run = OPERATIONS[operation]
    if (!run || request.method !== "POST") {
      return json(
        { error: { kind: "Error", message: `[Sixb] No session operation '${operation}'.` } },
        404
      )
    }
    const { args, events } = decodeBody(request) as {
      args?: readonly unknown[]
      events?: readonly SessionEvent[]
    }
    // What streamed before the operation reaches whoever watches first.
    if (events) await publishEvents(session, events)
    return json({ result: await run(session, args ?? [], request.signal) })
  } catch (error) {
    // No stream was returned to close the session when it ends.
    streaming = false
    const wire = encodeWireError(error)
    return json({ error: wire }, wireErrorStatus(wire))
  } finally {
    if (!streaming) await session.close()
  }
}

/** What a claim answers its runner. */
export interface ClaimedAgentRun<TRun extends AgentRunRecord = AgentRunRecord> {
  readonly run: TRun
  /** What each of its session's requests carries. */
  readonly runnerToken: string
  /** How often the session says its connection is alive while it works on an answer. */
  readonly heartbeatMs: number
}

/**
 * Claim a queued run for a runner that reaches it over HTTP: the caller decides who may. Returns
 * the claimed run and the runner token its runner sends with every session request, or null when
 * the run ended or another runner holds it. The run token its commands get comes from the run's
 * execution token, as the worker's does.
 *
 * A claim asked again, as its runner lost the answer, answers the same execution (`claimId`). Any
 * other running run is never taken over: it already streamed and billed what it did. Once its lease
 * lapsed, it ends interrupted here, as the lapsed-run sweep would end it, and the claim is refused.
 */
export async function claimAgentRunForRunner(
  host: AgentRunSessionHost,
  input: {
    readonly run: AgentRunRecord
    readonly leaseExpiresAt: string
    /** Names the claim, the same each time its runner asks. */
    readonly claimId?: string
    /** A computer's turn, which a move keeps from starting: the place it claims to run in. */
    readonly onComputer?: AgentThreadPlace
  }
): Promise<ClaimedAgentRun | null> {
  const executionToken =
    input.claimId === undefined
      ? createAgentRunExecutionToken()
      : agentRunClaimExecutionToken(input.run.id, input.claimId)
  const claimed = (run: AgentRunRecord | null): ClaimedAgentRun | null =>
    run?.status === "running" && run.execution?.token === executionToken
      ? {
          run,
          runnerToken: createAgentRunnerToken({
            projectId: host.projectId,
            runId: run.id,
            executionToken,
          }),
          heartbeatMs: SESSION_HEARTBEAT_MS,
        }
      : null

  // A claim that went through already, asked again as its answer was lost: its lease starts over, as
  // it ran while its runner did not hear of it.
  const holdAgain = async (run: AgentRunRecord): Promise<ClaimedAgentRun | null> => {
    try {
      return claimed(
        await host.storage.agents.runs.confirmExecutionOwnership({
          projectId: host.projectId,
          id: run.id,
          executionToken,
          leaseExpiresAt: new Date(grantedLease(input.leaseExpiresAt)),
        })
      )
    } catch (error) {
      if (isTerminalOrExecutionGone(error)) return null
      throw error
    }
  }

  if (claimed(input.run)) return holdAgain(input.run)
  if (input.run.status === "running") {
    const ended =
      agentRunLeaseLapsed(input.run) &&
      (await endInterruptedAgentRun(host, input.run, MAX_RUNNER_LEASE_MS))
    if (!ended) return null

    throw new AgentRunRefusedError(
      input.run.kind === "subagent"
        ? "[Sixb] This child stopped when its runner did; spawn it again with a new key."
        : "[Sixb] This turn stopped when its runner did; send your message again."
    )
  }

  const session = await claimAgentRun(host, {
    run: input.run,
    leaseExpiresAt: grantedLease(input.leaseExpiresAt),
    executionToken,
    ...(input.onComputer ? { onComputer: input.onComputer } : {}),
    ...(input.run.kind === "subagent" ? { cancelWith: [input.run.parentRunId] } : {}),
  })
  if (session) {
    await session.close()
    return claimed(session.run)
  }
  // The first try of this claim may have started it since the run was read.
  return claimed(
    await host.storage.agents.runs.getById({ projectId: host.projectId, id: input.run.id })
  )
}

/**
 * The furthest ahead a runner over HTTP holds its run: it renews well before, and one that stops
 * renewing lets the run go within this, for the repair pass to end it.
 */
const MAX_RUNNER_LEASE_MS = 2 * 60_000

/**
 * The lease a runner gets for the one it asked for: at least a whole one from now, by the server's
 * clock. A request made again after its connection was lost names a time that nears, or passed, and a
 * computer's clock may be behind.
 */
function grantedLease(leaseExpiresAt: string): string {
  const now = Date.now()
  const latest = now + MAX_RUNNER_LEASE_MS
  const requested = new Date(leaseExpiresAt).getTime()
  const granted = Number.isFinite(requested)
    ? Math.min(Math.max(requested, now + RUN_LEASE_MS), latest)
    : latest
  return new Date(granted).toISOString()
}

/**
 * A runner runs its turn's children itself, so it claims them with the turn's runner token: only a
 * child of that turn, which the turn spawned.
 */
async function claimChild(
  host: AgentRunSessionHost,
  session: AgentRunSession,
  request: SessionRequest
): Promise<Response> {
  const { args } = decodeBody(request) as { args?: readonly unknown[] }
  const [childRunId, leaseExpiresAt, claimId] = (args ?? []) as [string, string, string?]
  const child = await session.children.get(childRunId)
  if (child?.kind !== "subagent" || child.parentRunId !== session.run.id) {
    const wire = encodeWireError(
      new AgentRunRefusedError(
        `[Sixb] Agent run '${session.run.id}' claims only its own children, not '${childRunId}'.`
      )
    )
    return json({ error: wire }, wireErrorStatus(wire))
  }
  return json({
    result: await claimAgentRunForRunner(host, {
      run: child,
      leaseExpiresAt,
      ...(claimId === undefined ? {} : { claimId }),
    }),
  })
}

/**
 * The run a request's runner token holds now: the run it names, still running under that
 * execution. A run token is refused: it is what the run's own commands hold.
 */
async function admitRunner(
  host: AgentRunSessionHost,
  request: Request,
  runId: string
): Promise<AgentRunRecord | Response> {
  const token = request.headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1]
  if (!token || agentRunnerTokenRunId(token) !== runId) {
    return json(
      {
        error: {
          kind: "Error",
          message: "[Sixb] A run's session takes the runner token its claim returned.",
        },
      },
      401
    )
  }
  const run = await host.storage.agents.runs.getById({ projectId: host.projectId, id: runId })
  const executionToken = run?.execution?.token
  if (
    !run ||
    run.status !== "running" ||
    !executionToken ||
    !isValidAgentRunnerToken({ projectId: host.projectId, runId, executionToken, token })
  ) {
    // Its execution ended or moved to another runner: what the runner reads as lost ownership.
    const wire = encodeWireError(new AgentExecutionLostError(runId))
    return json({ error: wire }, wireErrorStatus(wire))
  }
  return run
}

/** Whether a Stop is recorded on the run, or on the turn a child stops with. */
async function stopRecorded(host: AgentRunSessionHost, run: AgentRunRecord): Promise<boolean> {
  if (run.cancelRequestedAt) return true
  if (run.kind !== "subagent") return false

  const parent = await host.storage.agents.runs.getById({
    projectId: host.projectId,
    id: run.parentRunId,
  })
  return Boolean(parent?.cancelRequestedAt)
}

/**
 * What a stopped run's runner hears for anything else: the aborted call a stopped run's session
 * gives in process, which a runner already reads as the run stopping.
 */
function stopped(run: AgentRunRecord): Response {
  const wire = {
    kind: "AbortError",
    message: `[Sixb] Agent run '${run.id}' was stopped: its runner only finishes it now.`,
  }
  return json({ error: wire }, wireErrorStatus(wire))
}

/**
 * Renew the lease, and say whether the run should stop: a cancel recorded on it, or on the run it
 * stops with, since its request was admitted. One recorded before never renews it.
 */
async function renew(
  session: AgentRunSession,
  leaseExpiresAt: string
): Promise<{ readonly cancelled: boolean }> {
  await session.renewLease(leaseExpiresAt)
  return { cancelled: session.cancelled.aborted }
}

/**
 * A runner's work, as its run's: in its run's thread, and authored by no one. Turns and children
 * never name an author: only a workflow step, which runs in the cloud, writes as its agent.
 */
function ownMessages(
  run: AgentRunRecord,
  messages: readonly AppendAgentMessageInput[]
): readonly AppendAgentMessageInput[] {
  return messages.map(({ authorPrincipal: _author, ...message }) => ({
    ...message,
    parts: message.parts.map(withSavedOutputChecked),
    projectId: run.projectId,
    threadId: run.threadId,
    runId: run.id,
  }))
}

/**
 * A call's saved output only where it names a stored file at the path the harness gives it: every
 * later run of the thread, or of a fork of it, writes that file at that path in its sandbox.
 */
function withSavedOutputChecked(part: AgentMessagePart): AgentMessagePart {
  if (part.type !== "tool-call" || part.state !== "output-available") return part
  if (part.outputFile === undefined || isAgentToolOutputFile(part.outputFile)) return part

  console.warn(
    `[Sixb] A runner's saved output for call '${part.toolCallId}' names no file of its own: its message keeps the output without it.`
  )
  const { outputFile: _outputFile, ...rest } = part
  return rest
}

/**
 * A call's messages, each file's URL parsed again: JSON carries it as text, and a provider's binding
 * reads its protocol to tell inline bytes from a link. The wire does not tag it, as it tags a date,
 * because a computer's app updates apart from the server, and every version of it sends the text.
 */
function withFileUrls(messages: readonly ModelMessage[]): readonly ModelMessage[] {
  return messages.map((message) => {
    if (message.role !== "user") return message

    const content = message.content.map((part) =>
      part.type === "file" ? { ...part, data: new URL(part.data) } : part
    )
    return { ...message, content }
  })
}

/** One model call, its events streamed back as lines of JSON as the provider sends them. */
async function streamModelCall(
  session: AgentRunSession,
  request: SessionRequest
): Promise<Response> {
  const { ref, call, measures } = decodeBody(request) as {
    ref: Parameters<AgentRunSession["models"]["language"]>[0]
    call: Omit<LanguageModelRequest, "signal">
    measures?: unknown
  }
  const model = await session.models.language(ref, { measures: measures !== false })

  let opened: Awaited<ReturnType<typeof model.stream>>
  try {
    opened = await model.stream({
      ...call,
      // Each request is a call of its own: one made again, as its answer was lost, is admitted and
      // recorded apart from the first, which may have been billed.
      callId: `model_call_${randomUUID()}`,
      messages: withFileUrls(call.messages),
      signal: request.signal,
    })
  } catch (error) {
    // The call failed before it answered: it crosses as a call that fails while it streams does.
    // No stream will close the session, so this does.
    await session.close()
    const wire = encodeModelCallError(error)
    return json({ error: wire }, wireErrorStatus(wire))
  }

  const encoder = new TextEncoder()
  const iterator = opened.events[Symbol.asyncIterator]()
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next()
        if (next.done) {
          controller.close()
          await session.close()
          return
        }

        // An error event crosses as the error it carries, which the runner throws as its model
        // loop would in process. Letting the call go records it, as the loop's reader does.
        if (next.value.type === "error") {
          await iterator.return?.()
          throw next.value.error
        }
        controller.enqueue(encoder.encode(`${encodeWireValue({ event: next.value })}\n`))
      } catch (error) {
        controller.enqueue(
          encoder.encode(`${encodeWireValue({ error: encodeModelCallError(error) })}\n`)
        )
        controller.close()
        await session.close()
      }
    },
    async cancel() {
      // The runner let the call go: the model reports it, unfinished.
      await iterator.return?.()
      await session.close()
    },
  })
  return new Response(body, { headers: { "content-type": JSON_LINES } })
}

interface SessionEvent {
  readonly method: string
  readonly input: unknown
}

/**
 * Live records, in the order the runner sent them. Best effort, as in process; a stopped run
 * streams no more.
 */
async function publishEvents(
  session: AgentRunSession,
  events: readonly SessionEvent[]
): Promise<void> {
  if (session.cancelled.aborted) return

  const sink = session.events as unknown as Record<string, (input: unknown) => Promise<void>>
  for (const { method, input } of events) {
    if (!EVENT_METHODS.has(method)) continue
    // A record about another run is not this runner's to publish.
    if (!aboutRun(session.run, method, input)) continue
    await sink[method]?.(input)
  }
}

const EVENT_METHODS = new Set([
  "publishStarted",
  "publishCompactionStarted",
  "publishCompactionCompleted",
  "publishCompactionFailed",
  "publishUiChunk",
  "publishMessageFinalized",
  "publishRunFinished",
])

function aboutRun(run: AgentRunRecord, method: string, input: unknown): boolean {
  const named =
    method === "publishStarted" || method === "publishRunFinished"
      ? (input as AgentRunRecord | undefined)
      : (input as { readonly run?: AgentRunRecord } | undefined)?.run
  return named?.id === run.id
}

async function putFile(session: AgentRunSession, request: SessionRequest): Promise<Response> {
  const { url } = request
  const size = url.searchParams.get("size")
  const fileRef = await session.files.put({
    body: request.body,
    ...(size === null ? {} : { expectedSizeBytes: Number(size) }),
    ...optionalParam(url, "fileName"),
    ...optionalParam(url, "mediaType"),
    ...optionalParam(url, "logicalPath"),
    signal: request.signal,
  })
  return json({ result: fileRef })
}

/** A file's bytes. Its id is its content's digest: a runner names only files it read of. */
async function openFile(session: AgentRunSession, request: SessionRequest): Promise<Response> {
  const blobId = request.url.searchParams.get("blobId") ?? ""
  return new Response(await session.files.open(blobId), {
    headers: { "content-type": "application/octet-stream" },
  })
}

function optionalParam(url: URL, name: string): Record<string, string> {
  const value = url.searchParams.get(name)
  return value === null ? {} : { [name]: value }
}

/** A body past {@link AGENT_RUN_SESSION_BODY_MAX_BYTES}, refused while it streams in. */
class SessionBodyTooLargeError extends Error {
  readonly name = "SessionBodyTooLargeError"
}

/** The request's body, read up to {@link AGENT_RUN_SESSION_BODY_MAX_BYTES}. */
async function readBody(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(request.headers.get("content-length") ?? Number.NaN)
  if (declared > AGENT_RUN_SESSION_BODY_MAX_BYTES) throw new SessionBodyTooLargeError()
  if (!request.body) return new Uint8Array()

  const chunks: Uint8Array[] = []
  let total = 0
  for await (const chunk of request.body) {
    total += chunk.byteLength
    if (total > AGENT_RUN_SESSION_BODY_MAX_BYTES) throw new SessionBodyTooLargeError()

    chunks.push(chunk)
  }

  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

function decodeBody(request: SessionRequest): unknown {
  return decodeWireValue(new TextDecoder().decode(request.body))
}

/**
 * Fail the run whose runner sent its session more than it reads, with the work it saved before: the
 * runner could not record that end itself, as the end it would send carries the same work, and the
 * run would wait for the sweep with no reason given. The runner learns its run is no longer its own.
 */
async function failTooLarge(
  host: AgentRunSessionHost,
  run: AgentRunRecord,
  operation: string
): Promise<Response> {
  const megabytes = AGENT_RUN_SESSION_BODY_MAX_BYTES / (1024 * 1024)
  const completedAt = new Date()
  const error = captureSixbFailure(
    withFailureMessage(
      createSixbError(
        "agent.execution_failed",
        `[Sixb] Agent run '${run.id}' sent its session more than ${megabytes} MiB in one request (${operation}).`
      ),
      `The conversation grew past the ${megabytes} MiB a computer run can send at once. Start a new conversation, or ask for less in one message.`
    ),
    {
      allowedCodes: AGENT_RUN_FAILURE_CODES,
      defaultCode: "agent.execution_failed",
      details:
        run.kind === "conversation"
          ? { runId: run.id, threadId: run.threadId }
          : { parentRunId: run.parentRunId, runId: run.id },
      at: completedAt,
    }
  )

  const session = await openAgentRunSession(host, run)
  try {
    await finishWithSavedWork(host, session, { status: "failed", error, completedAt })
  } catch (failure) {
    if (!(failure instanceof AgentExecutionLostError)) throw failure
  } finally {
    await session.close()
  }

  const wire = encodeWireError(new AgentExecutionLostError(run.id))
  return json({ error: wire }, wireErrorStatus(wire))
}

function json(body: unknown, status = 200): Response {
  // A line of its own: an answer that started with heartbeats is read by the line.
  return new Response(`${encodeWireValue(body)}\n`, {
    status,
    headers: { "content-type": "application/json" },
  })
}
