import {
  parseRetryAfter,
  type RestQueryParams,
  type RestRetryContext,
  readResponseBody,
  rest,
  shouldRetryRestRequest,
  withQuery,
} from "@sixb/connector-rest"
import type { ConnectorContext } from "@sixb/core"
import { ProjectMarkApiError } from "./errors"
import type { ResolvedProjectMarkOptions } from "./options"
import { isRecord } from "./validation"

/**
 * The longest wait a 429 may ask for and still be retried. ProjectMark counts requests by the
 * hour, so a longer wait is a spent quota: the error says when to come back instead.
 */
const MAX_RETRY_WAIT_MS = 60_000

type Method = "GET" | "POST" | "PUT" | "DELETE"

export interface ProjectMarkRequest {
  query?: RestQueryParams
  /** Sent as JSON. */
  body?: unknown
}

export interface ProjectMarkHttp {
  /** A request ProjectMark answers with one JSON object. */
  record<T>(method: Method, path: string, request?: ProjectMarkRequest): Promise<T>
  /** A request ProjectMark answers with a JSON array of objects. */
  records<T>(method: Method, path: string, request?: ProjectMarkRequest): Promise<T[]>
  /** A request whose answer has no shape to rely on. Resolves with the body as it came. */
  send(method: Method, path: string, request?: ProjectMarkRequest): Promise<unknown>
}

export async function createProjectMarkHttp(
  context: ConnectorContext,
  options: ResolvedProjectMarkOptions
): Promise<ProjectMarkHttp> {
  const api = await rest({
    baseUrl: options.baseUrl,
    timeoutMs: options.timeoutMs,
    minDelayMs: options.minDelayMs,
    retry: { maxRetries: options.maxRetries, shouldRetry },
  }).connect(context)

  async function send(
    method: Method,
    path: string,
    request: ProjectMarkRequest = {}
  ): Promise<unknown> {
    const token = await options.token()

    const response = await api.request(withQuery(path, request.query), {
      method,
      body: request.body,
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
    })

    const body = await readResponseBody(response)

    if (!response.ok)
      throw new ProjectMarkApiError(response.status, `${method} ${path}`, body, response.headers)

    return body
  }

  return {
    send,

    async record<T>(method: Method, path: string, request?: ProjectMarkRequest) {
      const body = await send(method, path, request)

      if (!isRecord(body)) throw invalidResponse(method, path, "expected a JSON object")

      return body as T
    },

    async records<T>(method: Method, path: string, request?: ProjectMarkRequest) {
      const body = await send(method, path, request)

      if (!Array.isArray(body) || !body.every(isRecord))
        throw invalidResponse(method, path, "expected a JSON array of objects")

      return body as T[]
    },
  }
}

/**
 * A read retries after a network error, a 429 or a 5xx. A write is sent again only after a 429,
 * which ProjectMark refused without applying: replaying any other failed write could apply it twice.
 */
function shouldRetry(context: RestRetryContext): boolean {
  if (context.response?.status !== 429) return shouldRetryRestRequest(context)

  const wait = parseRetryAfter(context.response.headers.get("retry-after"))

  return wait === null || wait <= MAX_RETRY_WAIT_MS
}

function invalidResponse(method: Method, path: string, reason: string): Error {
  return new Error(
    `[SixbProjectMark] Invalid ProjectMark response to ${method} ${path}: ${reason}.`
  )
}
