import { createReadStream } from "node:fs"
import { stat } from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { ReadableStream as NodeReadableStream } from "node:stream/web"
import type { ApiClient } from "../api-client"
import { CliError } from "../output"

// The version's own frame, as the API serves it to the app, on this computer: the check's browser
// opens it here, since it has no credential of its own and the API may only be reached through a
// sandbox's socket. Beside it, the version's queries, where a page opened with no app around it
// reads them.

/** What the frame's response says of a file that the browser needs. */
const PASSED_HEADERS = [
  "access-control-allow-origin",
  "accept-ranges",
  "cache-control",
  "content-range",
  "content-type",
  "x-content-type-options",
] as const

const QUERY_PATH = /^\/__sixb\/queries\/([a-z0-9][a-z0-9-]*)\.json$/

export interface FrameServer {
  /** Where the frame is, ending in `/`. */
  readonly url: string
  /** The queries that failed for the caller while the pages were open, by name, with why. */
  readonly failedQueries: ReadonlyMap<string, string>
  close(): void
}

export async function serveFrame(
  api: ApiClient,
  input: {
    /** The frame's path on the API, ending in `/`. */
    readonly frame: string
    /** Runs one of the version's queries as the caller. */
    readonly query: (name: string) => Promise<unknown>
    /** Files of the version that are here already, by path: a recording is read from there. */
    readonly recordings: ReadonlyMap<string, string>
  }
): Promise<FrameServer> {
  const failedQueries = new Map<string, string>()
  // A page is opened once for each width and theme: its queries are run once.
  const answers = new Map<string, Promise<unknown>>()
  let url = ""

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const { pathname, search } = new URL(request.url ?? "/", url)
    const name = QUERY_PATH.exec(pathname)?.[1]
    if (name) {
      const headers = { "access-control-allow-origin": "*", "content-type": "application/json" }
      const running = answers.get(name) ?? input.query(name)
      answers.set(name, running)
      try {
        const body = JSON.stringify(await running)
        response.writeHead(200, headers).end(body)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        failedQueries.set(name, reason)
        response.writeHead(statusOf(error), headers).end(JSON.stringify({ error: reason }))
      }
      return
    }

    const range = request.headers.range
    const here = input.recordings.get(decodeURIComponent(pathname.slice(1)))
    if (here && (await sendRecording(response, here, range))) return

    const file = await api.open(`${input.frame}${pathname.slice(1)}${search}`, {
      ...(range ? { headers: { range } } : {}),
    })
    const headers: Record<string, string> = {}
    for (const header of PASSED_HEADERS) {
      const value = file.headers.get(header)
      if (value !== null) headers[header] = value
    }
    // The frame's own policy, which names where it is served from: a page is checked under the
    // rules it opens under in the app, and reaches nothing more from here.
    const policy = file.headers.get("content-security-policy")
    if (policy) headers["content-security-policy"] = localPolicy(policy, input.frame, url)

    response.writeHead(file.status, headers)
    if (!file.body) return void response.end()
    await pipeline(Readable.fromWeb(file.body as unknown as NodeReadableStream), response)
  }

  const server = createServer((request, response) => {
    answer(request, response).catch((error: unknown) => {
      // The browser closed, or the answer broke off: there is no one left to tell.
      if (response.headersSent) response.destroy()
      else response.writeHead(statusOf(error)).end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`

  return {
    url,
    failedQueries,
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}

/** The frame's policy with this server in place of the API's address of the frame. */
export function localPolicy(policy: string, frame: string, url: string): string {
  return policy
    .split(" ")
    .map((word) => {
      const end = word.endsWith(";") ? ";" : ""
      return word.endsWith(`${frame}${end}`) ? `${url}${end}` : word
    })
    .join(" ")
}

/** Sends a recording from the disk, or the part of it asked for. False when it is not there. */
async function sendRecording(
  response: ServerResponse,
  file: string,
  range: string | undefined
): Promise<boolean> {
  const size = (await stat(file).catch(() => undefined))?.size
  if (!size) return false

  const asked = /^bytes=(\d+)-(\d*)$/.exec(range ?? "")
  const start = asked ? Number(asked[1]) : 0
  const end = asked?.[2] ? Math.min(Number(asked[2]), size - 1) : size - 1
  if (start > end) {
    response.writeHead(416, { "content-range": `bytes */${size}` }).end()
    return true
  }

  response.writeHead(asked ? 206 : 200, {
    "accept-ranges": "bytes",
    "access-control-allow-origin": "*",
    "content-length": String(end - start + 1),
    ...(asked ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
  })
  await pipeline(createReadStream(file, { start, end }), response)
  return true
}

function statusOf(error: unknown): number {
  return (error instanceof CliError && error.body.status) || 502
}
