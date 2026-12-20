import type { JsonValue } from "../json"

export interface ActionEventOrigin {
  readonly kind: "action"
  readonly actionId: string
  readonly runId: string
}

/** A direct SDK/runtime mutation, outside an Action or Projection. */
export interface RuntimeMutationEventOrigin {
  readonly kind: "runtime"
  readonly requestId: string
}

interface ProjectionEventOriginDetails {
  readonly projectionId: string
  readonly projectionRunId: string
  readonly datasetId: string
  readonly datasetVersionId: string
}

export interface ProjectionEventOrigin extends ProjectionEventOriginDetails {
  readonly kind: "projection"
  /** Which of the run's commits made the change, from zero. The one that ends the run has none. */
  readonly batchOrdinal?: number
}

export interface ProjectionTelemetryEventSource extends ProjectionEventOriginDetails {
  readonly kind: "projection"
  readonly batchOrdinal: number
}

export type TelemetryEventSource = RuntimeMutationEventOrigin | ProjectionTelemetryEventSource

export interface TelemetryEventOrigin {
  readonly kind: "telemetry"
  readonly source: TelemetryEventSource
}

/** Public provenance carried by stored events. Ontology facts use the full union. */
export type EventOrigin =
  | ActionEventOrigin
  | RuntimeMutationEventOrigin
  | ProjectionEventOrigin
  | TelemetryEventOrigin

export interface EventEnvelope {
  id: string
  schemaVersion: 1
  projectId: string
  occurredAt: string
  correlationId?: string
  causationId?: string
  idempotencyKey?: string
  origin?: EventOrigin
  metadata?: Record<string, JsonValue>
}
