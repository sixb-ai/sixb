import { parseRetryAfter } from "@sixb/connector-rest"
import { isRecord } from "./validation"

/**
 * ProjectMark answered a request with an error status.
 *
 * Its errors come as `{ "name": "NotFoundError", "message": "…" }`, and as
 * `{ "code": 500, "message": "…" }` for a failure it did not expect.
 */
export class ProjectMarkApiError extends Error {
  override readonly name = "ProjectMarkApiError"

  /** ProjectMark's error name, such as `NotFoundError`, or its code for an unexpected failure. */
  readonly code: string | undefined

  /** How long ProjectMark asked to wait before the next attempt, when it said so. */
  readonly retryAfterMs: number | undefined

  constructor(
    readonly status: number,
    /** What was attempted, such as `GET crm/opportunities`. Never holds a query string or a token. */
    readonly operation: string,
    /** The response body as it came: parsed JSON, text, or nothing. */
    readonly responseBody?: unknown,
    headers?: Headers
  ) {
    const code = errorCode(responseBody)
    const detail = errorDetail(responseBody)

    super(
      `[SixbProjectMark] ${operation} failed (HTTP ${status}${code ? `, ${code}` : ""})${detail ? `: ${detail}` : "."}`
    )

    this.code = code
    this.retryAfterMs = parseRetryAfter(headers?.get("retry-after") ?? null) ?? undefined
  }
}

function errorCode(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined

  if (typeof body.name === "string" && body.name.trim()) return body.name
  if (typeof body.code === "string" || typeof body.code === "number") return String(body.code)

  return undefined
}

function errorDetail(body: unknown): string | undefined {
  const detail = isRecord(body) ? body.message : body

  return typeof detail === "string" && detail.trim() ? detail.trim() : undefined
}
