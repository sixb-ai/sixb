import { readResponseBody, rest } from "@sixb/connector-rest"
import type { ConnectorContext, ConnectorTokenSource } from "@sixb/core"
import { ProcoreApiError } from "./errors"
import type { ResolvedProcoreOptions } from "./options"
import { nextPage } from "./pagination"
import { withQuery } from "./query"
import { createRateLimitPauses, MAX_RATE_LIMIT_WAIT_MS, procoreRetryPolicy } from "./rate-limit"
import type { ProcorePage } from "./types"
import { invalidResponse, isRecord, type JsonObject, nonEmpty } from "./validation"

export type ProcoreMethod = "GET" | "POST" | "PATCH" | "DELETE"

/** The company a request acts in, which Procore requires on every company resource. */
const COMPANY_HEADER = "Procore-Company-Id"

export interface ProcoreRequest {
  /** The query parameters, nested the way Procore reads them. */
  query?: object
  /** Sent as JSON, or as it is when it is `FormData`. */
  body?: unknown
  /** Sent as `Procore-Company-Id`, which every company resource requires. */
  companyId?: number
  headers?: Record<string, string>
  signal?: AbortSignal
}

export interface ProcoreHttp {
  /** A request whose answer is a JSON object. */
  object<T = JsonObject>(method: ProcoreMethod, path: string, request?: ProcoreRequest): Promise<T>
  /** A request whose answer is a JSON array. */
  array<T>(method: ProcoreMethod, path: string, request?: ProcoreRequest): Promise<T[]>
  /**
   * A list, with the paging Procore describes in its headers. The v2.0 webhooks routes wrap the
   * list in `data`.
   */
  page<T>(path: string, request?: ProcoreRequest, wrapped?: "data"): Promise<ProcorePage<T>>
  /** A request whose answer, if any, says nothing more than its status. */
  empty(method: ProcoreMethod, path: string, request?: ProcoreRequest): Promise<void>
}

export interface ProcoreHttpOptions {
  /** Report a rejected token to its source and send a read again. Defaults to true. */
  refreshRejectedTokens?: boolean
  /** A service account's requests count company by company; a user's, all together. */
  rateLimitPerCompany?: boolean
}

/**
 * Requests to the Procore REST API with the current access token. A token Procore rejects is
 * reported to its source, which issues another for the next request; only a read is sent again.
 */
export async function createProcoreHttp(
  context: ConnectorContext,
  tokens: ConnectorTokenSource,
  options: ResolvedProcoreOptions,
  { refreshRejectedTokens = true, rateLimitPerCompany = false }: ProcoreHttpOptions = {}
): Promise<ProcoreHttp> {
  const pauseFor = createRateLimitPauses(rateLimitPerCompany)

  const api = await rest({
    baseUrl: options.environment.api,
    timeoutMs: options.timeoutMs,
    retry: procoreRetryPolicy(options.maxRetries, (request) =>
      pauseFor(new Headers(request.init.headers).get(COMPANY_HEADER))
    ),
  }).connect(context)

  async function authorized(
    method: ProcoreMethod,
    path: string,
    request: ProcoreRequest
  ): Promise<Response> {
    const companyId = request.companyId === undefined ? null : String(request.companyId)
    const pause = pauseFor(companyId)
    const signal = request.signal
      ? AbortSignal.any([context.signal, request.signal])
      : context.signal

    for (let attempt = 0; ; attempt++) {
      const token = await tokens.get()
      context.signal.throwIfAborted()
      nonEmpty(token.accessToken, "access token")

      // Procore counts a refused request too: none is sent until the hourly window resets.
      const spentMs = pause.remainingMs()
      if (spentMs > MAX_RATE_LIMIT_WAIT_MS)
        throw new ProcoreApiError(
          429,
          `${method} ${path}`,
          { message: "Not sent: the rate limit window is spent" },
          undefined,
          spentMs
        )

      await pause.wait(signal)

      const response = await api.request(withQuery(path, request.query), {
        method,
        body: request.body,
        signal: request.signal,
        headers: {
          ...request.headers,
          Accept: "application/json",
          Authorization: `Bearer ${token.accessToken}`,
          ...(companyId === null ? {} : { [COMPANY_HEADER]: companyId }),
        },
      })

      pause.observe(response)

      if (response.status !== 401 || !refreshRejectedTokens) return response

      token.invalidate()
      if (method !== "GET" || attempt > 0) return response

      await response.body?.cancel()
    }
  }

  async function send(
    method: ProcoreMethod,
    path: string,
    request: ProcoreRequest = {}
  ): Promise<{ body: unknown; headers: Headers }> {
    const response = await authorized(method, path, request)
    const body = await readResponseBody(response)

    if (!response.ok)
      throw new ProcoreApiError(response.status, `${method} ${path}`, body, response.headers)

    return { body, headers: response.headers }
  }

  return {
    async object<T>(method: ProcoreMethod, path: string, request?: ProcoreRequest) {
      const { body } = await send(method, path, request)
      if (!isRecord(body)) throw invalidResponse(`${method} ${path}`, "expected a JSON object")

      return body as T
    },

    async array<T>(method: ProcoreMethod, path: string, request?: ProcoreRequest) {
      const { body } = await send(method, path, request)
      if (!Array.isArray(body)) throw invalidResponse(`${method} ${path}`, "expected a JSON array")

      return body as T[]
    },

    async page<T>(path: string, request?: ProcoreRequest, wrapped?: "data") {
      const { body: answer, headers } = await send("GET", path, request)

      const body = wrapped && isRecord(answer) ? answer[wrapped] : answer
      if (!Array.isArray(body))
        throw invalidResponse(
          `GET ${path}`,
          wrapped ? `expected a JSON array in ${wrapped}` : "expected a JSON array"
        )

      const total = count(headers.get("total"))
      const perPage = count(headers.get("per-page"))
      const next = nextPage(headers.get("link"))

      return {
        items: body as T[],
        ...(total === undefined ? {} : { total }),
        ...(perPage === undefined ? {} : { perPage }),
        ...(next === undefined ? {} : { nextPage: next }),
      }
    },

    async empty(method, path, request) {
      await send(method, path, request)
    },
  }
}

function count(value: string | null): number | undefined {
  const parsed = value === null ? Number.NaN : Number(value)

  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}
