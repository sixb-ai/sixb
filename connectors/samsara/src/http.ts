import { type RestQueryParams, readResponseBody, rest, withQuery } from "@sixb/connector-rest"
import type { ConnectorContext } from "@sixb/core"
import { SamsaraApiError } from "./errors"
import type { ResolvedSamsaraOptions } from "./options"
import type { SamsaraPage } from "./types"
import { isRecord } from "./validation"

/**
 * Reads of the Samsara API. Every route the connector covers is a `GET` that answers
 * `{ "data": … }`, with `pagination` beside it on a list.
 */
export interface SamsaraHttp {
  /** A route that answers one record as `data`. */
  record<T>(path: string, query?: RestQueryParams): Promise<T>
  /** A route that answers a page of records as `data` and its cursor as `pagination`. */
  page<T>(path: string, query?: RestQueryParams): Promise<SamsaraPage<T>>
}

export async function createSamsaraHttp(
  context: ConnectorContext,
  options: ResolvedSamsaraOptions
): Promise<SamsaraHttp> {
  // Reads only, so the REST client's default policy applies: a network error, a 429 or a 5xx is
  // retried after Retry-After or a capped exponential backoff.
  const api = await rest({
    baseUrl: options.baseUrl,
    timeoutMs: options.timeoutMs,
    minDelayMs: options.minDelayMs,
    retry: { maxRetries: options.maxRetries },
  }).connect(context)

  async function data(path: string, query?: RestQueryParams): Promise<unknown> {
    const token = await options.token()

    const response = await api.get(withQuery(path, query, { arrayFormat: "comma" }), {
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
    })

    const body = await readResponseBody(response)

    if (!response.ok)
      throw new SamsaraApiError(response.status, `GET ${path}`, body, response.headers)

    if (!isRecord(body) || !("data" in body))
      throw invalidResponse(path, "expected a JSON object with data")

    return body
  }

  return {
    async record<T>(path: string, query?: RestQueryParams) {
      const body = (await data(path, query)) as { data: unknown }

      if (!isRecord(body.data)) throw invalidResponse(path, "expected data to be an object")

      return body.data as T
    },

    async page<T>(path: string, query?: RestQueryParams) {
      const body = (await data(path, query)) as { data: unknown; pagination?: unknown }

      // Some lists, such as driver-vehicle assignments, answer `"data": null` when nothing matches.
      const records = body.data ?? []

      if (!Array.isArray(records)) throw invalidResponse(path, "expected data to be an array")

      // A few lists document their pagination as optional. Without it, the page is the last one.
      const pagination = isRecord(body.pagination) ? body.pagination : {}

      return {
        data: records as T[],
        pagination: {
          endCursor: typeof pagination.endCursor === "string" ? pagination.endCursor : "",
          hasNextPage: pagination.hasNextPage === true,
        },
      }
    },
  }
}

function invalidResponse(path: string, reason: string): Error {
  return new Error(`[SixbSamsara] Invalid Samsara response to GET ${path}: ${reason}.`)
}
