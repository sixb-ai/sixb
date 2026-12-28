import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import { noopLogger, type WebhookDefinition } from "@sixb/core"
import { procore, ProcoreApiError, type ProcoreClient, type ProcoreEventContext } from "../src"
import { connectServiceAccount, CREDENTIALS, json, recordFetch, rejection } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  jest.restoreAllMocks()
})

const SECRET = "webhook-secret"

/** A delivery of a v4.0 hook, as Procore documents it. */
const EVENT = {
  id: "01JMYXMZRBVKK0PC6XS8SA4QRE",
  timestamp: "2025-02-25T16:04:43.619085Z",
  reason: "update",
  company_id: "7",
  project_id: null,
  user_id: "5447",
  resource_type: "Company Users",
  resource_id: "42",
}

type Webhook = WebhookDefinition<unknown, ProcoreClient>
type VerifyContext = Parameters<NonNullable<Webhook["verify"]>>[0]
type HandleContext = Parameters<Webhook["handle"]>[0]

function eventsWebhook(onEvent: (context: ProcoreEventContext) => void = () => {}): Webhook {
  const [webhook] = procore({ auth: CREDENTIALS, webhookSecret: SECRET, onEvent }).webhooks ?? []
  if (!webhook) throw new Error("Expected the events webhook.")

  return webhook
}

function delivery(authorization: string | null): VerifyContext {
  return {
    request: new Request("https://app.test/api/webhooks/procore/events", {
      method: "POST",
      headers: authorization === null ? {} : { Authorization: authorization },
    }),
    rawBody: new TextEncoder().encode(JSON.stringify(EVENT)),
  } as unknown as VerifyContext
}

describe("Procore events webhook", () => {
  test("registers the events route only when onEvent is set", () => {
    expect(procore({ auth: CREDENTIALS }).webhooks).toBeUndefined()
    expect(eventsWebhook().id).toBe("events")
  })

  test("refuses to build without a secret unless told to", () => {
    expect(() => procore({ auth: CREDENTIALS, onEvent: () => {} })).toThrow("webhookSecret")
    expect(
      procore({ auth: CREDENTIALS, onEvent: () => {}, webhookAllowUnverified: true }).webhooks
    ).toHaveLength(1)
  })

  test.each([
    ["onEvent", { onEvent: () => {} }],
    ["webhookSecret", { webhookSecret: SECRET }],
  ])("is the service account's alone: %s", (_name, options) => {
    expect(() => procore({ auth: { oauth: CREDENTIALS }, ...options } as never)).toThrow(
      "Webhooks need the service account"
    )
  })

  test("accepts the Authorization header the hook was created with", async () => {
    await eventsWebhook().verify?.(delivery(`Bearer ${SECRET}`))
  })

  test.each([
    ["no header", null],
    ["another secret", "Bearer other"],
    ["the secret without its scheme", SECRET],
  ])("refuses a delivery with %s", async (_name, authorization) => {
    const webhook = eventsWebhook()
    const error = await rejection(
      Promise.resolve().then(() => webhook.verify?.(delivery(authorization)))
    )

    expect(String(error)).toContain("Invalid webhook Authorization header")
  })

  test("reads a v4.0 event and keys its delivery by the event id", async () => {
    const webhook = eventsWebhook()
    const event = webhook.body.parse(EVENT)

    expect(event).toEqual(EVENT)
    expect(await webhook.idempotencyKey?.({ body: event } as never)).toBe(EVENT.id)
  })

  test("names what to change for a hook of an older payload format", () => {
    const legacy = { id: 1, api_version: "v2.0", event_type: "update", resource_name: "RFIs" }

    expect(() => eventsWebhook().body.parse(legacy)).toThrow("payload_version v4.0")
    expect(() => eventsWebhook().body.parse({ ...EVENT, company_id: "" })).toThrow(
      "Unexpected webhook payload"
    )
  })

  test("hands the handler the event's company, and answers 200", async () => {
    const calls = recordFetch((call) =>
      call.url.pathname === "/oauth/token"
        ? json({ access_token: "service-1", token_type: "bearer", expires_in: 5400 })
        : json({ id: 42, name: "Ada Lovelace" })
    )
    const client = await connectServiceAccount()
    const seen: unknown[] = []

    const webhook = eventsWebhook(async ({ event, company }) => {
      seen.push(await (await company()).users.get(Number(event.resource_id)))
    })

    const answer = await webhook.handle({
      body: webhook.body.parse(EVENT),
      request: new Request("https://app.test/api/webhooks/procore/events", { method: "POST" }),
      sixb: {},
      logger: noopLogger,
      client: async () => client,
    } as unknown as HandleContext)

    expect(answer).toEqual({ status: 200 })
    expect(seen).toEqual([{ id: 42, name: "Ada Lovelace" }])
    expect(calls[1]?.url.pathname).toBe("/rest/v1.3/companies/7/users/42")
    expect(calls[1]?.headers.get("procore-company-id")).toBe("7")
  })

  test("answers an event whose record Procore refuses for good, so it holds no other", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {})
    const webhook = eventsWebhook(() => {
      throw new ProcoreApiError(404, "GET rest/v1.3/companies/7/users/42")
    })

    expect(await webhook.handle(handleContext(webhook))).toEqual({ status: 200 })
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      `[SixbProcore] Skipped the event ${EVENT.id} (Company Users update)`
    )
  })

  test.each([
    ["a 5xx", new ProcoreApiError(503, "GET rest/v1.3/companies/7/users/42")],
    ["a rate limit", new ProcoreApiError(429, "GET rest/v1.3/companies/7/users/42")],
    ["any other error", new Error("storage unavailable")],
  ])("fails on %s, for Procore to send the event again", async (_name, failure) => {
    const webhook = eventsWebhook(() => {
      throw failure
    })

    expect(await rejection(webhook.handle(handleContext(webhook)))).toBe(failure)
  })
})

function handleContext(webhook: Webhook): HandleContext {
  return {
    body: webhook.body.parse(EVENT),
    request: new Request("https://app.test/api/webhooks/procore/events", { method: "POST" }),
    sixb: {},
    logger: noopLogger,
    client: async () => ({}),
  } as unknown as HandleContext
}
