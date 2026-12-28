import { afterEach, describe, expect, test } from "bun:test"
import type { ProcoreWebhookTriggerInput } from "../src"
import { connect, json, type RecordedCall, recordFetch, rejection } from "./helpers"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const URL_A = "https://app.test/api/webhooks/procore/events"
const USERS: ProcoreWebhookTriggerInput[] = [
  { resource_name: "Company Users", event_type: "create" },
  { resource_name: "Company Users", event_type: "update" },
]

type FakeTrigger = ProcoreWebhookTriggerInput & { id: string }

interface FakeHook {
  id: string
  namespace: string
  destination_url: string
  payload_version: string
  destination_headers: { Authorization?: string } | null
  status: string
}

/** One item a page, with the `Link` header Procore adds, so that every list takes several pages. */
function paged(call: RecordedCall, items: unknown[]): Response {
  const page = Number(call.url.searchParams.get("page") ?? 1)
  const next = new URL(call.url)
  next.searchParams.set("page", String(page + 1))

  return json(
    { data: items.slice(page - 1, page) },
    200,
    page < items.length ? { Link: `<${next.href}>; rel="next"` } : {}
  )
}

/**
 * Procore's company webhooks, kept in memory. A resource named `Nothing` is refused, and a trigger
 * id starting with `locked` is kept on delete, each with HTTP 207.
 */
function procoreWebhooks(hooks: FakeHook[] = [], triggers: Record<string, FakeTrigger[]> = {}) {
  let next = 0
  const base = "/rest/v2.0/companies/7/webhooks/hooks"

  const calls = recordFetch((call: RecordedCall) => {
    const path = call.url.pathname
    const body = call.body === undefined ? undefined : JSON.parse(String(call.body))
    const triggerPath = /^.*\/hooks\/([^/]+)\/triggers(\/bulk)?$/.exec(path)

    if (path === base && call.method === "GET") {
      const namespace = call.url.searchParams.get("namespace")
      return paged(
        call,
        hooks.filter((hook) => hook.namespace === namespace)
      )
    }

    if (path === base && call.method === "POST") {
      const hook = { id: `h${++next}`, status: "active", ...body }
      hooks.push(hook)
      return json({ data: hook }, 201)
    }

    if (path.startsWith(`${base}/`) && call.method === "PATCH") {
      const hook = hooks.find((candidate) => path.endsWith(`/${candidate.id}`))
      Object.assign(hook ?? {}, body)
      return json({ data: hook })
    }

    if (path.startsWith(`${base}/`) && call.method === "DELETE" && !triggerPath) {
      hooks.splice(
        hooks.findIndex((candidate) => path.endsWith(`/${candidate.id}`)),
        1
      )
      return new Response(null, { status: 204 })
    }

    if (triggerPath) {
      const hookId = triggerPath[1] as string
      triggers[hookId] ??= []
      const held = triggers[hookId]

      if (call.method === "GET") return paged(call, held)

      if (call.method === "POST") {
        const created = (body as ProcoreWebhookTriggerInput[]).map((input) => {
          if (input.resource_name === "Nothing")
            return { ...input, error: { code: "invalid_resource", message: "Unknown resource" } }

          const trigger = { id: `t${++next}`, ...input }
          held.push(trigger)
          return trigger
        })
        return json({ data: created }, created.some((trigger) => "error" in trigger) ? 207 : 201)
      }

      if (call.method === "DELETE") {
        const ids = body as string[]
        const failed = ids.filter((triggerId) => triggerId.startsWith("locked"))
        const succeeded = ids.filter((triggerId) => !failed.includes(triggerId))
        triggers[hookId] = held.filter((trigger) => !succeeded.includes(trigger.id))

        return json(
          { data: failed.length ? { succeeded, failed } : { succeeded } },
          failed.length ? 207 : 200
        )
      }
    }

    throw new Error(`Unexpected request: ${call.method} ${path}`)
  })

  return { calls, hooks, triggers }
}

async function webhooks() {
  return (await connect()).company(7).webhooks
}

describe("ensureHook", () => {
  test("creates the namespace's hook and its triggers", async () => {
    const procore = procoreWebhooks()

    const result = await (
      await webhooks()
    ).ensureHook({
      namespace: "acme-sync",
      destination_url: URL_A,
      secret: "secret",
      triggers: USERS,
    })

    expect(result.createdHook).toBe(true)
    expect(procore.hooks).toEqual([
      {
        id: "h1",
        status: "active",
        payload_version: "v4.0",
        namespace: "acme-sync",
        destination_url: URL_A,
        destination_headers: { Authorization: "Bearer secret" },
      },
    ])
    expect(result.createdTriggers.map((trigger) => trigger.event_type)).toEqual([
      "create",
      "update",
    ])
    expect(result.deletedTriggerIds).toEqual([])
  })

  test("changes nothing but the hook's settings the second time", async () => {
    const procore = procoreWebhooks()
    const input = {
      namespace: "acme-sync",
      destination_url: URL_A,
      secret: "secret",
      triggers: USERS,
    }

    await (await webhooks()).ensureHook(input)
    procore.calls.length = 0
    const again = await (await webhooks()).ensureHook({ ...input, secret: "rotated" })

    expect(again).toMatchObject({ createdHook: false, createdTriggers: [], deletedTriggerIds: [] })
    expect(procore.calls.map((call) => call.method)).toEqual(["GET", "PATCH", "GET", "GET"])
    expect(procore.hooks[0]?.destination_headers).toEqual({ Authorization: "Bearer rotated" })
  })

  test("adds the triggers asked for and deletes the others", async () => {
    const procore = procoreWebhooks(
      [
        {
          id: "h1",
          namespace: "acme-sync",
          destination_url: URL_A,
          payload_version: "v4.0",
          destination_headers: null,
          status: "disabled",
        },
      ],
      {
        h1: [
          { id: "t1", resource_name: "Company Users", event_type: "create" },
          { id: "t2", resource_name: "Projects", event_type: "delete" },
        ],
      }
    )

    const result = await (
      await webhooks()
    ).ensureHook({
      namespace: "acme-sync",
      destination_url: URL_A,
      secret: null,
      triggers: [...USERS, USERS[0] as ProcoreWebhookTriggerInput],
    })

    expect(result.createdTriggers.map((trigger) => trigger.event_type)).toEqual(["update"])
    expect(result.deletedTriggerIds).toEqual(["t2"])
    expect(procore.triggers.h1?.map((trigger) => trigger.event_type)).toEqual(["create", "update"])
    expect(procore.hooks[0]).toMatchObject({ status: "active", destination_headers: null })
  })

  test("leaves the namespace's hook of another URL alone", async () => {
    const other = {
      id: "h9",
      namespace: "acme-sync",
      destination_url: "https://staging.test/events",
      payload_version: "v4.0",
      destination_headers: null,
      status: "active",
    }
    const procore = procoreWebhooks([{ ...other }])

    const result = await (
      await webhooks()
    ).ensureHook({
      namespace: "acme-sync",
      destination_url: URL_A,
      secret: "secret",
      triggers: USERS,
    })

    expect(result.createdHook).toBe(true)
    expect(procore.hooks[0]).toEqual(other)
  })

  test("keeps one hook for the URL, the oldest, when two runs created one each", async () => {
    const hook = (id: string, created_at: string) => ({
      id,
      created_at,
      namespace: "acme-sync",
      destination_url: URL_A,
      payload_version: "v4.0",
      destination_headers: null,
      status: "active",
    })
    const procore = procoreWebhooks([hook("h9", "2026-12-02"), hook("h8", "2026-12-01")])

    const result = await (
      await webhooks()
    ).ensureHook({
      namespace: "acme-sync",
      destination_url: "https://APP.test:443/api/webhooks/procore/events",
      secret: "secret",
      triggers: USERS,
    })

    expect(result).toMatchObject({ createdHook: false, deletedHookIds: ["h9"] })
    expect(procore.hooks.map((candidate) => candidate.id)).toEqual(["h8"])
  })

  test("keeps one trigger per event, whatever its case", async () => {
    const procore = procoreWebhooks(
      [
        {
          id: "h1",
          namespace: "acme-sync",
          destination_url: URL_A,
          payload_version: "v4.0",
          destination_headers: null,
          status: "active",
        },
      ],
      {
        h1: [
          { id: "t1", resource_name: "Company Users", event_type: "CREATE" },
          { id: "t2", resource_name: "Company Users", event_type: "create" },
          { id: "t3", resource_name: "Company Users", event_type: "update" },
        ],
      }
    )

    const result = await (
      await webhooks()
    ).ensureHook({
      namespace: "acme-sync",
      destination_url: URL_A,
      secret: null,
      triggers: USERS,
    })

    expect(result).toMatchObject({ createdTriggers: [], deletedTriggerIds: ["t2"] })
    expect(procore.triggers.h1?.map((trigger) => trigger.id)).toEqual(["t1", "t3"])
  })

  test("says which triggers Procore kept", async () => {
    procoreWebhooks(
      [
        {
          id: "h1",
          namespace: "acme-sync",
          destination_url: URL_A,
          payload_version: "v4.0",
          destination_headers: null,
          status: "active",
        },
      ],
      { h1: [{ id: "locked-1", resource_name: "Projects", event_type: "delete" }] }
    )

    const error = await rejection(
      (await webhooks()).ensureHook({
        namespace: "acme-sync",
        destination_url: URL_A,
        secret: null,
        triggers: USERS,
      })
    )

    expect(String(error)).toContain("Procore kept triggers locked-1 of the hook h1")
  })

  test("says which triggers Procore refused", async () => {
    procoreWebhooks()

    const error = await rejection(
      (await webhooks()).ensureHook({
        namespace: "acme-sync",
        destination_url: URL_A,
        secret: "secret",
        triggers: [{ resource_name: "Nothing", event_type: "update" }],
      })
    )

    expect(String(error)).toContain(
      "Procore refused triggers of the hook h1: Nothing update (invalid_resource: Unknown resource)"
    )
  })

  test.each([
    [{ namespace: "Acme Sync", destination_url: URL_A }, "namespace must hold"],
    [{ namespace: "acme-sync", destination_url: "http://app.test/events" }, "HTTPS URL"],
  ])("refuses %j before any request", async (input, message) => {
    const procore = procoreWebhooks()

    const error = await rejection(
      (await webhooks()).ensureHook({ ...input, secret: null, triggers: USERS })
    )

    expect(String(error)).toContain(message)
    expect(procore.calls).toHaveLength(0)
  })
})
