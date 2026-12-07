import { parseRetryAfter } from "@sixb/connector-rest"
import { isRecord } from "./validation"

/** Canva answered a request with an error status. */
export class CanvaApiError extends Error {
  override readonly name = "CanvaApiError"

  /** Canva's error code, such as `design_not_found` or `too_many_requests`. */
  readonly code: string | undefined

  /** Where the user upgrades their Canva plan. Sent with `quota_exceeded`. */
  readonly upsellUrl: string | undefined

  /** How long Canva asked to wait before the next attempt, when it said so. */
  readonly retryAfterMs: number | undefined

  constructor(
    readonly status: number,
    /** What was attempted, such as `GET designs/DAF123`. Never holds a query string or a token. */
    readonly operation: string,
    body?: unknown,
    headers?: Headers
  ) {
    const code = stringField(body, "code")
    const detail = stringField(body, "message")

    super(
      `[SixbCanva] ${operation} failed (HTTP ${status}${code ? `, ${code}` : ""})${detail ? `: ${detail}` : "."}`
    )

    this.code = code
    this.upsellUrl = stringField(body, "upsell_url")
    this.retryAfterMs = parseRetryAfter(headers?.get("retry-after") ?? null) ?? undefined
  }
}

/** An asynchronous Canva job did not produce its result. */
export class CanvaJobError extends Error {
  override readonly name = "CanvaJobError"

  constructor(
    /** The kind of job, such as `export` or `asset upload`. */
    readonly job: string,
    /** Read the job again with the resource's `get`. */
    readonly jobId: string,
    /** Canva's failure code, or `timed_out` when the job was still running at the deadline. */
    readonly code: string,
    detail: string
  ) {
    super(`[SixbCanva] The ${job} job ${jobId} failed (${code}): ${detail}`)
  }
}

function stringField(body: unknown, key: string): string | undefined {
  const value = isRecord(body) ? body[key] : undefined
  return typeof value === "string" && value.trim() ? value : undefined
}
