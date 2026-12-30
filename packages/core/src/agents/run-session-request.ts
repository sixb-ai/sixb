import { backoffDelay, type BackoffPolicy, waitUnlessAborted } from "../shared/backoff"
import { connectionErrorCode, connectionNeverOpened, lostConnectionCode } from "./model-call-retry"
import { decodeWireError, decodeWireValue, type WireError } from "./run-session-wire"

// How a runner's request reaches its server over a network that drops, sleeps and changes: it is
// made again when its connection is lost, and a connection that goes silent counts as lost. The
// server's side of the silence is run-session-heartbeat.ts.

/**
 * How a request is made again when its connection is lost: for about a minute in all, as long as a
 * run is held without a renewal. Counted in tries, not by the clock, so a computer that slept
 * through that minute still asks again once it wakes.
 */
const REQUEST_RETRY: BackoffPolicy & { readonly retries: number } = {
  retries: 12,
  initialMs: 250,
  maxMs: 8_000,
}

/** The slowest upload a request waits for, in bytes per millisecond: about half a megabit. */
const SLOWEST_UPLOAD = 64

/** What a proxy answers for a server that is restarting, in place of the session's own answer. */
const PROXY_STATUSES = new Set([502, 503, 504])

/** A computer that is offline finds no host: here a lost connection, as its claim reached one. */
const HOST_NOT_FOUND = "ENOTFOUND"

/** Sends one request; `fetch`, unless a runner brings its own. */
export type SendRequest = (request: Request) => Promise<Response>

export interface ServerRequest {
  readonly url: URL
  readonly method: "GET" | "POST"
  readonly headers: Readonly<Record<string, string>>
  readonly body?: string | Uint8Array<ArrayBuffer>
  /** The caller's own stop: the request is then neither waited for nor made again. */
  readonly signal?: AbortSignal
  /**
   * When it is made again: whenever its connection is lost, which is the default; only when the
   * connection never opened, for what must not run twice; or never.
   */
  readonly repeat?: "lost" | "unopened" | "never"
  /** How long the connection may say nothing while an answer is awaited; no limit when absent. */
  readonly silenceMs?: number
}

/** The connection to the server was lost, or went silent, before the answer was whole. */
export class ServerConnectionLostError extends Error {
  readonly name = "ServerConnectionLostError"
  constructor(
    message: string,
    /** As fetch names a lost connection: a model call that meets it midway is made again. */
    readonly code: string
  ) {
    super(message)
  }
}

/** Make a request and read its result, or throw the error it crossed as. */
export async function requestResult<T>(send: SendRequest, request: ServerRequest): Promise<T> {
  return resultOf<T>(await requestAgain(send, request, readAnswer))
}

/** Make a request for bytes, read whole: a connection lost midway asks for them again. */
export async function requestBytes(
  send: SendRequest,
  request: ServerRequest
): Promise<Uint8Array<ArrayBuffer>> {
  const answer = await requestAgain(send, request, async (response) =>
    response.ok ? new Uint8Array(await response.arrayBuffer()) : readAnswer(response)
  )
  return answer instanceof Uint8Array ? answer : resultOf(answer)
}

/**
 * Open a stream. Only its opening is made again: what it already streamed is its reader's to keep
 * or drop, so a connection lost later throws a {@link ServerConnectionLostError} from the stream.
 */
export async function requestStream(
  send: SendRequest,
  request: ServerRequest
): Promise<ReadableStream<Uint8Array>> {
  const answer = await requestAgain(send, request, async (response) =>
    response.ok && response.body ? response.body : readAnswer(response)
  )
  return answer instanceof ReadableStream ? answer : resultOf(answer)
}

async function requestAgain<T>(
  send: SendRequest,
  request: ServerRequest,
  read: (response: Response) => Promise<T>
): Promise<T> {
  const { repeat = "lost", signal } = request
  for (let attempt = 0; ; attempt += 1) {
    signal?.throwIfAborted()
    try {
      return await read(await sendWatched(send, request))
    } catch (error) {
      signal?.throwIfAborted()
      const offline = connectionErrorCode(error) === HOST_NOT_FOUND
      const code = offline ? HOST_NOT_FOUND : lostConnectionCode(error)
      if (code === undefined) throw error
      const unopened = offline || connectionNeverOpened(code)
      if (repeat === "never" || (repeat === "unopened" && !unopened)) {
        throw new ServerConnectionLostError("[Sixb] The connection to the project was lost.", code)
      }

      if (attempt === REQUEST_RETRY.retries) {
        // Without a code: whoever called has nothing left to ask again.
        throw new Error("[Sixb] The project could not be reached.", { cause: error })
      }
      await waitUnlessAborted(backoffDelay(attempt, REQUEST_RETRY), signal)
    }
  }
}

/** Send a request once, counting a connection that says nothing for `silenceMs` as lost. */
async function sendWatched(send: SendRequest, request: ServerRequest): Promise<Response> {
  const { url, method, headers, body, signal, silenceMs } = request
  if (silenceMs === undefined) return send(new Request(url, { method, headers, body, signal }))

  const silent = new AbortController()
  const watched = async <T>(ms: number, awaited: Promise<T>): Promise<T> => {
    const timer = setTimeout(
      () =>
        silent.abort(
          new ServerConnectionLostError(
            `[Sixb] The connection to the project said nothing for ${Math.round(ms / 1_000)} seconds.`,
            "ETIMEDOUT"
          )
        ),
      ms
    )
    try {
      return await awaited
    } finally {
      clearTimeout(timer)
    }
  }

  const response = await watched(
    // The server says nothing until it has the body.
    silenceMs + (body?.length ?? 0) / SLOWEST_UPLOAD,
    send(
      new Request(url, {
        method,
        headers,
        body,
        signal: signal ? AbortSignal.any([signal, silent.signal]) : silent.signal,
      })
    )
  )
  if (!response.body) return response

  // Only a read that waits is timed: a reader busy with what it read keeps the connection.
  const reader = response.body.getReader()
  const answer = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await watched(silenceMs, reader.read())
        if (done) controller.close()
        else controller.enqueue(value)
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 }
  )
  return new Response(answer, { status: response.status, headers: response.headers })
}

interface Answer {
  readonly result?: unknown
  readonly error?: WireError
}

/** The session's answer. One a proxy gave in its place, or cut short, counts as lost. */
async function readAnswer(response: Response): Promise<Answer> {
  const text = await response.text()
  try {
    return decodeWireValue(text) as Answer
  } catch {
    const message = `[Sixb] The run session answered ${response.status} without a session body.`
    throw response.ok || PROXY_STATUSES.has(response.status)
      ? new ServerConnectionLostError(message, "ECONNRESET")
      : new Error(message)
  }
}

function resultOf<T>(answer: Answer): T {
  if (answer.error) throw decodeWireError(answer.error)
  return answer.result as T
}
