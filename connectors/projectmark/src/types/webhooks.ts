import type { ProjectMarkTimestamp } from "./common"

/** `company` is a CRM company and `workforce` a team of an opportunity or a project. */
export type ProjectMarkWebhookResourceType =
  | "contact"
  | "opportunity"
  | "companyProject"
  | "company"
  | "workforce"
  | "professional"

export type ProjectMarkWebhookEvent = "create" | "update" | "delete"

/** A subscription: ProjectMark posts to `url` when one of `events` happens to a `resourceType`. */
export interface ProjectMarkWebhook {
  id: string
  companyId: number
  url: string
  resourceType: ProjectMarkWebhookResourceType
  events: ProjectMarkWebhookEvent[]
  /** Whether deliveries are signed. The secret itself is never returned. */
  hasSecret: boolean
  createdAt: ProjectMarkTimestamp
  updatedAt: ProjectMarkTimestamp
}

export interface ProjectMarkWebhookCreateInput {
  /** Where ProjectMark posts. Must be an HTTPS URL. */
  url: string
  resourceType: ProjectMarkWebhookResourceType
  /** At least one event. */
  events: ProjectMarkWebhookEvent[]
  /** With a secret, ProjectMark signs each delivery (HMAC-SHA256) in `X-Webhook-Signature`. */
  secret?: string
}
