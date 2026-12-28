import type { ProcoreHttp } from "../http"
import { listAll } from "../pagination"
import type {
  ProcoreDeleteWebhookTriggersResult,
  ProcoreListWebhookDeliveriesOptions,
  ProcoreListWebhookHooksOptions,
  ProcorePageOptions,
  ProcoreWebhookDelivery,
  ProcoreWebhookHook,
  ProcoreWebhookResource,
  ProcoreWebhooksResource,
  ProcoreWebhookTrigger,
  ProcoreWebhookTriggerFailure,
  ProcoreWebhookTriggerInput,
} from "../types"
import { id, invalidResponse, isRecord, type JsonObject, segment } from "../validation"

/** The largest page the webhooks routes answer. */
const MAX_PER_PAGE = 100

/**
 * Procore's Webhooks API at one scope: a company's, or one project's. Every route answers inside
 * `data`, and names hooks and triggers by string ids.
 */
export function createWebhooksResource(
  http: ProcoreHttp,
  companyId: number,
  projectId?: number
): ProcoreWebhooksResource {
  const base =
    projectId === undefined
      ? `rest/v2.0/companies/${companyId}/webhooks`
      : `rest/v2.0/companies/${companyId}/projects/${id(projectId, "projectId")}/webhooks`

  const hook = (hookId: string) => `${base}/hooks/${segment(hookId, "hookId")}`

  async function data<T>(answer: Promise<JsonObject>, operation: string): Promise<T> {
    const { data } = await answer
    if (data === undefined || data === null) throw invalidResponse(operation, `"data" is missing`)

    return data as T
  }

  const resource: ProcoreWebhooksResource = {
    async resources(options) {
      const { signal, ...query } = options

      return http.page<ProcoreWebhookResource>(
        `${base}/resources`,
        { query, companyId, signal },
        "data"
      )
    },

    hooks: {
      async list(options = {}) {
        const { signal, ...query } = options

        return http.page<ProcoreWebhookHook>(`${base}/hooks`, { query, companyId, signal }, "data")
      },

      listAll(options: ProcoreListWebhookHooksOptions = {}) {
        return listAll(resource.hooks.list, options)
      },

      async get(hookId, options = {}) {
        const answer = http.object("GET", hook(hookId), { companyId, signal: options.signal })

        return data(answer, "GET webhooks/hooks/{id}")
      },

      async create(input, options = {}) {
        const answer = http.object("POST", `${base}/hooks`, {
          body: input,
          companyId,
          signal: options.signal,
        })

        return data(answer, "POST webhooks/hooks")
      },

      async update(hookId, input, options = {}) {
        const answer = http.object("PATCH", hook(hookId), {
          body: input,
          companyId,
          signal: options.signal,
        })

        return data(answer, "PATCH webhooks/hooks/{id}")
      },

      async delete(hookId, options = {}) {
        return http.empty("DELETE", hook(hookId), { companyId, signal: options.signal })
      },
    },

    triggers: {
      async list(hookId, options = {}) {
        const { signal, ...query } = options

        return http.page<ProcoreWebhookTrigger>(
          `${hook(hookId)}/triggers`,
          { query, companyId, signal },
          "data"
        )
      },

      listAll(hookId, options: ProcorePageOptions = {}) {
        return listAll((page) => resource.triggers.list(hookId, page), options)
      },

      async create(hookId, input, options = {}) {
        const answer = http.object("POST", `${hook(hookId)}/triggers`, {
          body: input,
          companyId,
          signal: options.signal,
        })

        return data(answer, "POST webhooks/hooks/{id}/triggers")
      },

      async createMany(hookId, inputs, options = {}) {
        const answer = http.object("POST", `${hook(hookId)}/triggers/bulk`, {
          body: inputs,
          companyId,
          signal: options.signal,
        })

        const created = await data<unknown>(answer, "POST webhooks/hooks/{id}/triggers/bulk")
        if (!Array.isArray(created))
          throw invalidResponse("POST webhooks/hooks/{id}/triggers/bulk", `"data" is not an array`)

        return created as (ProcoreWebhookTrigger | ProcoreWebhookTriggerFailure)[]
      },

      async delete(hookId, triggerId, options = {}) {
        const path = `${hook(hookId)}/triggers/${segment(triggerId, "triggerId")}`

        return http.empty("DELETE", path, { companyId, signal: options.signal })
      },

      async deleteMany(hookId, triggerIds, options = {}) {
        const answer = http.object("DELETE", `${hook(hookId)}/triggers/bulk`, {
          body: triggerIds.map((triggerId) => segment(triggerId, "triggerId")),
          companyId,
          signal: options.signal,
        })

        return data<ProcoreDeleteWebhookTriggersResult>(
          answer,
          "DELETE webhooks/hooks/{id}/triggers/bulk"
        )
      },
    },

    deliveries: {
      async list(hookId, options = {}) {
        const { signal, ...query } = options

        return http.page<ProcoreWebhookDelivery>(
          `${hook(hookId)}/deliveries`,
          { query, companyId, signal },
          "data"
        )
      },

      listAll(hookId, options: ProcoreListWebhookDeliveriesOptions = {}) {
        return listAll((page) => resource.deliveries.list(hookId, page), options)
      },
    },

    async ensureHook(input, options = {}) {
      const { signal } = options
      const namespace = hookNamespace(input.namespace)
      const destination_url = destinationUrl(input.destination_url)
      const wanted = uniqueTriggers(input.triggers)

      // The namespace's hooks for this URL, oldest first, so that two runs keep the same one.
      // A hook for another URL is another deployment's, and is left alone.
      const hooks = resource.hooks.listAll({ namespace, per_page: MAX_PER_PAGE, signal })
      const [existing, ...duplicates] = (await Array.fromAsync(hooks))
        .filter((candidate) => sameUrl(candidate.destination_url, destination_url))
        .sort(oldestFirst)

      const settings = {
        payload_version: "v4.0" as const,
        namespace,
        destination_url,
        destination_headers: input.secret ? { Authorization: `Bearer ${input.secret}` } : null,
      }

      // Updated every time: Procore answers the secret redacted, so a changed one cannot be seen.
      const ensured = existing
        ? await resource.hooks.update(existing.id, { ...settings, status: "active" }, { signal })
        : await resource.hooks.create(settings, { signal })

      const current = await Array.fromAsync(
        resource.triggers.listAll(ensured.id, { per_page: MAX_PER_PAGE, signal })
      )

      // One trigger per wanted event: the others, and any second copy, go.
      const wantedKeys = new Set(wanted.map(triggerKey))
      const kept = new Set<string>()
      const extra = current.filter((trigger) => {
        const key = triggerKey(trigger)
        if (!wantedKeys.has(key) || kept.has(key)) return true

        kept.add(key)
        return false
      })
      const missing = wanted.filter((trigger) => !kept.has(triggerKey(trigger)))

      // Created before the others are deleted, so the hook never misses an event it should deliver.
      const created = missing.length
        ? await resource.triggers.createMany(ensured.id, missing, { signal })
        : []

      const refused = created.filter(isRefused)
      if (refused.length)
        throw new Error(
          `[SixbProcore] Procore refused triggers of the hook ${ensured.id}: ` +
            refused
              .map(
                (trigger) => `${trigger.resource_name} ${trigger.event_type} (${failure(trigger)})`
              )
              .join("; ")
        )

      const deleted = extra.length
        ? await resource.triggers.deleteMany(
            ensured.id,
            extra.map((trigger) => trigger.id),
            { signal }
          )
        : {}

      if (deleted.failed?.length)
        throw new Error(
          `[SixbProcore] Procore kept triggers ${deleted.failed.join(", ")} of the hook ${ensured.id}.`
        )

      // A second hook for the URL would deliver every event twice.
      for (const duplicate of duplicates) await resource.hooks.delete(duplicate.id, { signal })

      return {
        hook: ensured,
        createdHook: !existing,
        createdTriggers: created.filter(
          (trigger): trigger is ProcoreWebhookTrigger => !isRefused(trigger)
        ),
        deletedTriggerIds: deleted.succeeded ?? [],
        deletedHookIds: duplicates.map((duplicate) => duplicate.id),
      }
    },
  }

  return resource
}

/** Event types compared without case: Procore's reference shows both `delete` and `CREATED`. */
function triggerKey(trigger: Partial<ProcoreWebhookTriggerInput>): string {
  return `${trigger.resource_name}\u0000${trigger.event_type?.toLowerCase()}`
}

/** Compared as URLs, so that a host written in capitals or a default port still matches. */
function sameUrl(candidate: string | undefined, url: string): boolean {
  return candidate !== undefined && URL.parse(candidate)?.href === URL.parse(url)?.href
}

function oldestFirst(left: ProcoreWebhookHook, right: ProcoreWebhookHook): number {
  return (
    (left.created_at ?? "").localeCompare(right.created_at ?? "") || left.id.localeCompare(right.id)
  )
}

function uniqueTriggers(triggers: ProcoreWebhookTriggerInput[]): ProcoreWebhookTriggerInput[] {
  if (!Array.isArray(triggers))
    throw new Error("[SixbProcore] triggers must list the events the hook delivers.")

  const unique = new Map<string, ProcoreWebhookTriggerInput>()

  for (const trigger of triggers) {
    if (!isRecord(trigger) || !trigger.resource_name?.trim() || !trigger.event_type?.trim())
      throw new Error("[SixbProcore] Each trigger needs a resource_name and an event_type.")

    unique.set(triggerKey(trigger), {
      resource_name: trigger.resource_name,
      event_type: trigger.event_type,
    })
  }

  return [...unique.values()]
}

/** With HTTP 207, a trigger Procore refused carries its `error` in place of an id. */
function isRefused(
  trigger: ProcoreWebhookTrigger | ProcoreWebhookTriggerFailure
): trigger is ProcoreWebhookTriggerFailure {
  return "error" in trigger && trigger.error !== undefined
}

function failure(trigger: ProcoreWebhookTriggerFailure): string {
  return [trigger.error?.code, trigger.error?.message].filter(Boolean).join(": ") || "no reason"
}

/** Procore allows lowercase letters, digits and dashes. */
function hookNamespace(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9-]+$/.test(value))
    throw new Error(
      "[SixbProcore] namespace must hold lowercase letters, digits and dashes, such as acme-sync."
    )

  return value
}

/** Procore delivers only to a public HTTPS endpoint. */
function destinationUrl(value: unknown): string {
  const url = typeof value === "string" ? URL.parse(value) : null
  if (!url || url.protocol !== "https:")
    throw new Error("[SixbProcore] destination_url must be an HTTPS URL.")

  return value as string
}
