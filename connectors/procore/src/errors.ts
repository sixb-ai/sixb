import { rateLimitWaitMs } from "./rate-limit"
import { isRecord } from "./validation"

/** Procore answered a request with an error status. */
export class ProcoreApiError extends Error {
  override readonly name = "ProcoreApiError"

  /** What Procore said went wrong, from the `message`, `error` or `errors` of its answer. */
  readonly detail: string | undefined

  /** Reasons by attribute, when Procore gives them, such as `{ "name": ["can't be blank"] }`. */
  readonly errors: Record<string, string[]> | undefined

  /**
   * How long to wait before sending again: until the rate limit window resets after a 429, or
   * Procore's `Retry-After` after a 503.
   */
  readonly retryAfterMs: number | undefined

  constructor(
    readonly status: number,
    /** What was attempted, such as `GET rest/v1.1/projects`. Never holds a query or a token. */
    readonly operation: string,
    /** Procore's answer, as JSON when it is JSON. */
    readonly body?: unknown,
    headers?: Headers,
    retryAfterMs = headers ? rateLimitWaitMs(status, headers) : undefined
  ) {
    const detail = describe(body)
    super(`[SixbProcore] ${operation} failed (HTTP ${status})${detail ? `: ${detail}` : "."}`)

    this.detail = detail
    this.errors = attributeErrors(body)
    this.retryAfterMs = retryAfterMs
  }
}

/** Procore's errors take several shapes, by API version and by tool. */
function describe(body: unknown): string | undefined {
  // A gateway answers a page of HTML, which says nothing a message can carry.
  if (typeof body === "string")
    return /^\s*</.test(body) ? undefined : body.trim().slice(0, 300) || undefined
  if (!isRecord(body)) return undefined

  for (const key of ["message", "error", "errors", "reason"]) {
    const value = body[key]
    if (typeof value === "string" && value.trim()) return value

    if (Array.isArray(value)) {
      const messages = value.filter((entry) => typeof entry === "string" && entry.trim())
      if (messages.length) return messages.join("; ")
    }

    if (isRecord(value)) {
      const reasons = Object.entries(value).map(
        ([field, why]) => `${field} ${[why].flat().join(", ")}`
      )
      if (reasons.length) return reasons.join("; ")
    }
  }

  return undefined
}

function attributeErrors(body: unknown): Record<string, string[]> | undefined {
  const errors = isRecord(body) ? body.errors : undefined
  if (!isRecord(errors)) return undefined

  return Object.fromEntries(
    Object.entries(errors).map(([field, why]) => [field, [why].flat().map(String)])
  )
}
