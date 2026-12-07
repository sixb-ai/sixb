import {
  type RestClient,
  type RestQueryParams,
  type RestRequestInit,
  readResponseBody,
  rest,
  withQuery,
} from "@sixb/connector-rest"
import type { ConnectorContext, ConnectorTokenSource } from "@sixb/core"
import { CanvaApiError } from "./errors"
import type { ResolvedCanvaOptions } from "./options"
import type { CanvaFileBody } from "./types"
import { invalidResponse, isRecord, type JsonObject, nonEmpty } from "./validation"

const API_BASE = "https://api.canva.com/rest/v1/"

type Method = "GET" | "POST" | "PATCH" | "DELETE"

export interface CanvaRequest {
  query?: RestQueryParams
  /** Sent as JSON. */
  body?: unknown
  signal?: AbortSignal
}

export interface CanvaHttp {
  /** Aborted when the connector shuts down. */
  readonly signal: AbortSignal
  /** A request whose answer is a JSON object. */
  json(method: Method, path: string, request?: CanvaRequest): Promise<JsonObject>
  /** A request Canva answers without a body. */
  empty(method: Method, path: string, request?: CanvaRequest): Promise<void>
  /** Sends a file as the request body, with its description in a header as Canva expects it. */
  upload(
    path: string,
    file: CanvaFileBody,
    metadata: { header: string; value: JsonObject },
    signal?: AbortSignal
  ): Promise<JsonObject>
  /** Fetches a signed file link without credentials. */
  download(url: string, signal?: AbortSignal): Promise<Response>
}

/**
 * Reads retry transient failures and replay once after a rejected token. Writes are sent once:
 * they carry no idempotency key, so a replayed write could create a second design, comment or job.
 */
export async function createCanvaHttp(
  context: ConnectorContext,
  tokens: ConnectorTokenSource,
  options: ResolvedCanvaOptions,
  refreshRejectedTokens = true
): Promise<CanvaHttp> {
  const retry = { maxRetries: options.maxRetries }

  const api = await rest({ baseUrl: API_BASE, timeoutMs: options.timeoutMs, retry }).connect(
    context
  )

  // A large file takes longer than any sensible request timeout: the caller's signal bounds it.
  const uploads = await rest({ baseUrl: API_BASE }).connect(context)

  // Signed file links must never receive the API bearer token.
  const files = await rest({ baseUrl: API_BASE, retry }).connect(context)

  /**
   * Sends a request with the current token. A token Canva rejects is reported to Sixb, which
   * issues another one for the next request; only a read is sent again, once.
   */
  async function authorized(
    client: RestClient,
    path: string,
    init: RestRequestInit & { method: Method }
  ): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = await tokens.get()
      context.signal.throwIfAborted()
      nonEmpty(token.accessToken, "managed access token")

      const response = await client.request(path, {
        ...init,
        headers: {
          ...init.headers,
          Accept: "application/json",
          Authorization: `Bearer ${token.accessToken}`,
        },
      })

      if (response.status !== 401 || !refreshRejectedTokens) return response

      token.invalidate()
      if (init.method !== "GET" || attempt > 0) return response

      await response.body?.cancel()
    }
  }

  async function read(response: Response, operation: string): Promise<unknown> {
    const body = await readResponseBody(response)
    if (!response.ok) throw new CanvaApiError(response.status, operation, body, response.headers)

    return body
  }

  function jsonObject(body: unknown): JsonObject {
    if (!isRecord(body)) throw invalidResponse("expected a JSON object")

    return body
  }

  async function send(method: Method, path: string, request: CanvaRequest = {}): Promise<unknown> {
    const response = await authorized(
      api,
      withQuery(path, request.query, { arrayFormat: "comma" }),
      { method, body: request.body, signal: request.signal }
    )

    return read(response, `${method} ${path}`)
  }

  return {
    signal: context.signal,

    async json(method, path, request) {
      return jsonObject(await send(method, path, request))
    },

    async empty(method, path, request) {
      await send(method, path, request)
    },

    async upload(path, file, metadata, signal) {
      const response = await authorized(uploads, path, {
        method: "POST",
        body: file,
        signal,
        headers: {
          "Content-Type": "application/octet-stream",
          [metadata.header]: JSON.stringify(metadata.value),
        },
      })

      return jsonObject(await read(response, `POST ${path}`))
    },

    async download(url, signal) {
      const response = await files.get(fileUrl(url).href, { signal, credentials: "omit" })

      if (!response.ok) {
        await response.body?.cancel()
        throw new CanvaApiError(response.status, "File download")
      }

      return response
    },
  }
}

function fileUrl(value: string): URL {
  let url: URL | undefined
  try {
    url = new URL(value)
  } catch {
    /* Reported below, with the other invalid shapes. */
  }

  if (!url || url.protocol !== "https:" || url.username || url.password)
    throw new Error("[SixbCanva] Invalid file URL: expected an HTTPS link without credentials.")

  return url
}
