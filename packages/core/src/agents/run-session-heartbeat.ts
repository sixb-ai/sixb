// A runner tells a slow answer from a dead connection by what it hears: while its server works on
// an answer, it says so. The runner's side is run-session-request.ts.

/**
 * How often a server still working on an answer sends a blank line, which JSON and lines of JSON
 * both ignore. A claim tells its runner, for it to give up on a connection that misses several.
 */
export const SESSION_HEARTBEAT_MS = 10_000

/** Lines of JSON: each one whole, whatever comes between them. */
export const JSON_LINES = "application/x-ndjson"

const NEWLINE = 10
const BLANK_LINE = new Uint8Array([NEWLINE])

/**
 * Send an answer of JSON, or of lines of JSON, with a heartbeat whenever it has nothing to say for
 * a while. One not ready by the first heartbeat starts with it, as a 200: an error it then ends in
 * is its body's to tell. `gone` hears that the runner left.
 */
export async function withHeartbeats(
  answer: Promise<Response>,
  gone: (reason: unknown) => void
): Promise<Response> {
  const ready = await orHeartbeat(answer)
  // JSON is whole once it is ready; lines still come one at a time.
  if (ready && ready.headers.get("content-type") !== JSON_LINES) return ready

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let next: Promise<{ readonly done: boolean; readonly value?: Uint8Array }> | undefined
  const read = async () => {
    reader ??= (await answer).body?.getReader()
    return reader ? reader.read() : { done: true }
  }
  let betweenLines = true
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (!ready) controller.enqueue(BLANK_LINE)
    },
    async pull(controller) {
      next ??= read()
      let chunk = await orHeartbeat(next)
      // Never inside a line still being sent.
      while (!chunk && !betweenLines) chunk = await orHeartbeat(next)
      if (!chunk) return controller.enqueue(BLANK_LINE)

      next = undefined
      if (chunk.done || !chunk.value) return controller.close()
      betweenLines = chunk.value.at(-1) === NEWLINE
      controller.enqueue(chunk.value)
    },
    async cancel(reason) {
      gone(reason)
      if (reader) await reader.cancel(reason)
      else await (await answer).body?.cancel(reason)
    },
  })
  return new Response(body, {
    headers: ready?.headers ?? { "content-type": JSON_LINES },
  })
}

/** What `awaited` gives, or null once a heartbeat is due. */
async function orHeartbeat<T>(awaited: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const due = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), SESSION_HEARTBEAT_MS)
  })
  try {
    return await Promise.race([awaited, due])
  } finally {
    clearTimeout(timer)
  }
}
