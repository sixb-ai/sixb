import { timingSafeEqual } from "node:crypto"
import type { WebhookDefinition, WebhookVerification, WebhookVerificationSubject } from "@sixb/core"
import { defineWebhook, warnUnverifiedWebhook } from "@sixb/core"
import { ProcoreApiError } from "./errors"
import type { ProcoreClient, ProcoreEvent, ProcoreEventHandler } from "./types"
import { isRecord } from "./validation"

/** How the messages about the route's verification name it and its options. */
export const PROCORE_WEBHOOK: WebhookVerificationSubject = {
  connector: "SixbProcore",
  verifies: "the Authorization header Procore sends back",
  credentialOption: "`webhookSecret` on `procore()`",
  allowOption: "`webhookAllowUnverified: true`",
}

type ProcoreEventsWebhookOptions = WebhookVerification & {
  readonly onEvent: ProcoreEventHandler
}

/**
 * The route Procore delivers a hook's events to. Procore signs nothing: a hook sends back the
 * `Authorization` header it was created with, which the route compares with `Bearer <secret>`.
 *
 * The event id is the idempotency key: once a delivery succeeded, the same event sent again does
 * not run the handler. Procore takes any 2xx as delivered.
 */
export function createProcoreEventsWebhook(
  options: ProcoreEventsWebhookOptions
): WebhookDefinition<ProcoreEvent, ProcoreClient> {
  warnUnverifiedWebhook(PROCORE_WEBHOOK, options)

  const expected = options.credential ? Buffer.from(`Bearer ${options.credential}`) : undefined

  return defineWebhook("events")
    .post()
    .json({ parse: parseProcoreEvent })
    .verify(({ request }) => {
      if (!expected) return

      const received = Buffer.from(request.headers.get("authorization") ?? "")
      if (received.length !== expected.length || !timingSafeEqual(received, expected))
        throw new Error("[SixbProcore] Invalid webhook Authorization header.")
    })
    .idempotencyKey(({ body }) => body.id)
    .handle<ProcoreClient>(async ({ body, request, sixb, logger, client }) => {
      try {
        await options.onEvent({
          event: body,
          request,
          sixb,
          logger,
          client,
          async company() {
            return (await client()).company(Number(body.company_id))
          },
        })
      } catch (error) {
        // Procore holds every later event of the hook until this one is answered with a 2xx, for
        // up to 12 hours, then discards them all. A record it refuses to show, such as a deleted
        // one, stays refused: the event is answered instead of holding the others.
        if (!refusedForGood(error)) throw error

        console.warn(
          `[SixbProcore] Skipped the event ${body.id} (${body.resource_type} ${body.reason}): ${error.message}`
        )
      }

      return { status: 200 }
    })
}

/**
 * The v4.0 payload: string ids, `reason` and `resource_type`. A hook of an older version names
 * `event_type` and `resource_name` instead, and is refused with what to change.
 */
export function parseProcoreEvent(value: unknown): ProcoreEvent {
  if (isRecord(value) && "api_version" in value)
    throw new Error(
      "[SixbProcore] The webhook sent an older payload format: create the hook with payload_version v4.0."
    )

  if (
    !isRecord(value) ||
    !isText(value.id) ||
    !isText(value.reason) ||
    !isText(value.resource_type) ||
    !isText(value.resource_id) ||
    !isText(value.company_id) ||
    !/^\d+$/.test(value.company_id)
  )
    throw new Error("[SixbProcore] Unexpected webhook payload.")

  return {
    id: value.id,
    timestamp: typeof value.timestamp === "string" ? value.timestamp : "",
    reason: value.reason,
    resource_type: value.resource_type,
    resource_id: value.resource_id,
    company_id: value.company_id,
    project_id: optionalText(value.project_id),
    user_id: optionalText(value.user_id),
  }
}

/** A 4xx other than a timeout or a rate limit: sending the same request again changes nothing. */
function refusedForGood(error: unknown): error is ProcoreApiError {
  return (
    error instanceof ProcoreApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  )
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== ""
}

function optionalText(value: unknown): string | null {
  return isText(value) ? value : null
}
