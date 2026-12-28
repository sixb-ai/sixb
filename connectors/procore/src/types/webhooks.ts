import type { Logger, Sixb } from "@sixb/core"
import type { ProcoreClient, ProcoreCompanyClient } from "./client"
import type { ProcorePageOptions } from "./common"

/**
 * One event Procore delivers, in the v4.0 payload format. Every id is a string. It says what
 * changed, not how: read the record back with the client.
 */
export interface ProcoreEvent {
  /** The event's ULID, unique and sortable by time. */
  id: string
  /** When the change happened, in ISO 8601. */
  timestamp: string
  /** Usually `create`, `update` or `delete`; v4.0 may add others. */
  reason: string
  /** The resource as Procore names it in triggers, such as `Company Users`. */
  resource_type: string
  resource_id: string
  company_id: string
  /** Absent or null for a company resource. */
  project_id?: string | null
  /** The user who made the change, the service account included. */
  user_id?: string | null
}

export interface ProcoreEventContext {
  readonly event: ProcoreEvent
  readonly request: Request
  readonly sixb: Sixb
  readonly logger: Logger
  /** The service account's client, created on first use. */
  client(): Promise<ProcoreClient>
  /** The event's company, opened on the service account's client. */
  company(): Promise<ProcoreCompanyClient>
}

/**
 * Handles one delivery. Procore gives up on an answer after 5 seconds and sends the event again:
 * keep the handler short, such as requesting the sync of what changed.
 *
 * A throw holds every later event of the hook until this one succeeds, for up to 12 hours, after
 * which Procore discards them. A `ProcoreApiError` 4xx, such as a deleted record, is logged and the
 * event answered; Procore sends the event again after any other error.
 */
export type ProcoreEventHandler = (context: ProcoreEventContext) => Promise<void> | void

/** The payload formats of Procore's webhooks. The connector receives v4.0. */
export type ProcorePayloadVersion = "v4.0" | "v3.0" | "v2.0"

/** The endpoint Procore delivers a company's or a project's events to. */
export interface ProcoreWebhookHook {
  id: string
  /** `disabled` pauses delivery. */
  status?: "active" | "disabled"
  payload_version?: string
  namespace?: string
  destination_url?: string
  /** Procore answers the header redacted. */
  destination_headers?: { Authorization?: string }
  /** With `include_trigger_count`. */
  trigger_count?: number
  /** Null for a project hook. */
  company_id?: string | null
  /** Null for a company hook. */
  project_id?: string | null
  /** `classic` for a standard hook. */
  hook_type?: string
  created_at?: string
  updated_at?: string
}

export interface ProcoreListWebhookHooksOptions extends ProcorePageOptions {
  /** Procore requires it on a company's hooks; a project's hooks take it as a filter. */
  namespace?: string
  payload_version?: string
  include_trigger_count?: boolean
}

export interface ProcoreCreateWebhookHookInput {
  payload_version: ProcorePayloadVersion
  /** Unique to the app, the same in every company: lowercase letters, digits and dashes. */
  namespace: string
  /** A public HTTPS URL. */
  destination_url: string
  /** Sent with each delivery: `{ Authorization: "Bearer <secret>" }` lets the route verify it. */
  destination_headers?: { Authorization?: string } | null
}

export interface ProcoreUpdateWebhookHookInput extends Partial<ProcoreCreateWebhookHookInput> {
  status?: "active" | "disabled"
}

/** One resource and event a hook delivers. */
export interface ProcoreWebhookTrigger {
  id: string
  webhook_hook_id?: string
  resource_name?: string
  event_type?: string
  company_id?: string | null
  project_id?: string | null
}

export interface ProcoreWebhookTriggerInput {
  /** As the webhook resources list names it, such as `Company Users`. */
  resource_name: string
  /** One of the resource's `actions`, such as `create`, `update` or `delete`. */
  event_type: string
}

/** A trigger Procore could not create, among others it did, with HTTP 207. */
export interface ProcoreWebhookTriggerFailure extends Partial<ProcoreWebhookTriggerInput> {
  error?: { code?: string; message?: string }
  webhook_hook_id?: string
  company_id?: string
  project_id?: string
}

export interface ProcoreDeleteWebhookTriggersResult {
  succeeded?: string[]
  /** Present when Procore answers HTTP 207. */
  failed?: string[]
}

/** What Procore sent for one event, and how the endpoint answered each attempt. */
export interface ProcoreWebhookDelivery {
  id: string
  status?: "delivered" | "failed" | "discarded" | "enqueued" | "retrying"
  /** The event, in the legacy shape the deliveries list keeps for every hook. */
  payload?: {
    id?: number
    ulid?: string
    timestamp?: string
    metadata?: {
      source_user_id?: number
      source_company_id?: number
      source_project_id?: number
      source_application_id?: string | null
      source_operation_id?: string | null
    }
    user_id?: number
    company_id?: number
    project_id?: number
    api_version?: string
    event_type?: "create" | "update" | "delete"
    resource_name?: string
    resource_id?: number
  }
  delivery_attempts?: {
    id?: string
    success?: boolean
    response_status?: number | null
    response_body?: string
    response_headers?: Record<string, unknown>
    started_at?: string
    completed_at?: string
  }[]
}

/** Procore keeps 28 days of deliveries. */
export interface ProcoreListWebhookDeliveriesOptions extends ProcorePageOptions {
  /** Sent as `filter[...]`, singular, as this endpoint names them. */
  filter?: {
    status?: "succeeded" | "failed" | "discarded" | "enqueued" | "retrying"
    resource_name?: string
    event_type?: string
    /** `YYYY-MM-DD`. */
    start?: string
    /** `YYYY-MM-DD`. */
    end?: string
  }
  sort?: string
}

/** A resource a hook can deliver events for. */
export interface ProcoreWebhookResource {
  name?: string
  category?: string
  tool?: string
  payload_version?: ProcorePayloadVersion
  /** The `event_type` values a trigger can take. */
  actions?: string[]
  scope?: "company" | "project"
}

export interface ProcoreListWebhookResourcesOptions extends ProcorePageOptions {
  payload_version: ProcorePayloadVersion
  payload_format?: string
  /** Every resource in one answer; `page` and `per_page` are then ignored. */
  all?: boolean
  /** Company webhooks only: lists project resources after the company's. */
  include_project_resources?: boolean
}

/** The hook a namespace should have, and the events it should deliver. */
export interface ProcoreEnsureWebhookHookInput {
  namespace: string
  destination_url: string
  /**
   * The connector's `webhookSecret`, which Procore sends back as `Authorization: Bearer <secret>`.
   * `null` for a route registered with `webhookAllowUnverified`.
   */
  secret: string | null
  triggers: ProcoreWebhookTriggerInput[]
}

export interface ProcoreEnsureWebhookHookResult {
  hook: ProcoreWebhookHook
  /** Whether the hook had to be created. */
  createdHook: boolean
  /** Other hooks of the namespace for the same URL, such as two deploys created at once. */
  deletedHookIds: string[]
  createdTriggers: ProcoreWebhookTrigger[]
  deletedTriggerIds: string[]
}
