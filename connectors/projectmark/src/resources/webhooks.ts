import type { ProjectMarkHttp } from "../http"
import type {
  ProjectMarkWebhookCreateInput,
  ProjectMarkWebhookEvent,
  ProjectMarkWebhookResourceType,
  ProjectMarkWebhooksResource,
} from "../types"
import { nonEmpty, recordId } from "../validation"

const PATH = "crm/webhooks"

const RESOURCE_TYPES: readonly ProjectMarkWebhookResourceType[] = [
  "contact",
  "opportunity",
  "companyProject",
  "company",
  "workforce",
  "professional",
]

const EVENTS: readonly ProjectMarkWebhookEvent[] = ["create", "update", "delete"]

export function createWebhooksResource(http: ProjectMarkHttp): ProjectMarkWebhooksResource {
  return {
    async list() {
      return http.records("GET", PATH)
    },

    async create(input) {
      return http.record("POST", PATH, { body: webhookBody(input) })
    },

    async delete(id) {
      await http.send("DELETE", `${PATH}/${recordId(id, "webhook id")}`)
    },
  }
}

/** ProjectMark's own rules, checked before the request so the failure names the field. */
function webhookBody(input: ProjectMarkWebhookCreateInput): ProjectMarkWebhookCreateInput {
  const { url, resourceType, events, secret } = input

  if (typeof url !== "string" || !URL.canParse(url) || new URL(url).protocol !== "https:")
    throw new Error("[SixbProjectMark] url must be an HTTPS URL.")

  if (!RESOURCE_TYPES.includes(resourceType))
    throw new Error(`[SixbProjectMark] resourceType must be one of ${RESOURCE_TYPES.join(", ")}.`)

  if (!Array.isArray(events) || events.length === 0)
    throw new Error("[SixbProjectMark] events must name at least one event.")

  if (events.some((event) => !EVENTS.includes(event)) || new Set(events).size !== events.length)
    throw new Error(`[SixbProjectMark] events must be distinct values among ${EVENTS.join(", ")}.`)

  return {
    url,
    resourceType,
    events,
    ...(secret === undefined ? {} : { secret: nonEmpty(secret, "secret") }),
  }
}
