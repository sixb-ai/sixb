import type { EventEnvelope } from "../envelope"
import type { PropertyChanges } from "../property-changes"

/** A link event names the link and the link properties that changed, without their values. */
export interface LinkEventPayload {
  sourceTypeId: string
  sourceId: string
  linkId: string
  targetTypeId: string
  targetId: string
  changes: PropertyChanges
}

export interface LinkCreatedEvent extends EventEnvelope {
  type: "link.created"
  topic: "links"
  partitionKey: string
  commitId: string
  payload: LinkEventPayload
}

export interface LinkUpdatedEvent extends EventEnvelope {
  type: "link.updated"
  topic: "links"
  partitionKey: string
  commitId: string
  payload: LinkEventPayload
}

export interface LinkDeletedEvent extends EventEnvelope {
  type: "link.deleted"
  topic: "links"
  partitionKey: string
  commitId: string
  payload: LinkEventPayload
}

export type LinkEvent = LinkCreatedEvent | LinkUpdatedEvent | LinkDeletedEvent
