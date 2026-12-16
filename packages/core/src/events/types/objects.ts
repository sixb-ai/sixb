import type { EventEnvelope } from "../envelope"
import type { PropertyChanges } from "../property-changes"

/**
 * An object event names the object and the properties that changed. It carries no values: a
 * consumer that needs them reads the object.
 */
export interface ObjectEventPayload {
  objectTypeId: string
  primaryId: string
  changes: PropertyChanges
}

export interface ObjectCreatedEvent extends EventEnvelope {
  type: "object.created"
  topic: "objects"
  partitionKey: string
  commitId: string
  payload: ObjectEventPayload
}

export interface ObjectUpdatedEvent extends EventEnvelope {
  type: "object.updated"
  topic: "objects"
  partitionKey: string
  commitId: string
  payload: ObjectEventPayload
}

export interface ObjectDeletedEvent extends EventEnvelope {
  type: "object.deleted"
  topic: "objects"
  partitionKey: string
  commitId: string
  payload: ObjectEventPayload
}

export type ObjectEvent = ObjectCreatedEvent | ObjectUpdatedEvent | ObjectDeletedEvent
