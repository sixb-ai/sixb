import { parseRetryAfter } from "@sixb/connector-rest"
import { isRecord } from "./validation"

/**
 * Samsara answered a request with an error status.
 *
 * Its errors come as `{ "message": "…", "requestId": "…" }`. A 403 whose message speaks of
 * licenses means the organization's plan does not include the feature; one that speaks of scopes
 * means the token lacks that resource's read scope.
 */
export class SamsaraApiError extends Error {
  override readonly name = "SamsaraApiError"

  /** Samsara's id for the request, which its support asks for. */
  readonly requestId: string | undefined

  /** How long Samsara asked to wait before the next attempt, when it said so. */
  readonly retryAfterMs: number | undefined

  constructor(
    readonly status: number,
    /** What was attempted, such as `GET trips/stream`. Never holds a query string or a token. */
    readonly operation: string,
    /** The response body as it came: parsed JSON, text, or nothing. */
    readonly responseBody?: unknown,
    headers?: Headers
  ) {
    const detail = errorDetail(responseBody)
    const requestId = isRecord(responseBody) ? text(responseBody.requestId) : undefined

    super(
      `[SixbSamsara] ${operation} failed (HTTP ${status})${detail ? `: ${detail}` : "."}${requestId ? ` (request ${requestId})` : ""}`
    )

    this.requestId = requestId
    this.retryAfterMs = parseRetryAfter(headers?.get("retry-after") ?? null) ?? undefined
  }
}

function errorDetail(body: unknown): string | undefined {
  return text(isRecord(body) ? body.message : body)
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}
