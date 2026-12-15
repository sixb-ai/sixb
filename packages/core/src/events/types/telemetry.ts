import type { EventEnvelope } from "../envelope"

/** One telemetry point: its value and when it was read. */
export interface TelemetryReading<TValue = unknown> {
  value: TValue
  at: string
  unit?: string
}

/**
 * What one commit appended to one series: how many points, the span they cover, and the newest of
 * them. The points themselves stay in storage; read the series' history for them.
 */
export interface TelemetryAppendedEventPayload<TValue = unknown> {
  objectTypeId: string
  objectId: string
  propertyId: string
  count: number
  from: string
  to: string
  latest: TelemetryReading<TValue>
}

export interface TelemetryAppendedEvent extends EventEnvelope {
  type: "telemetry.appended"
  topic: "telemetry"
  partitionKey: string
  payload: TelemetryAppendedEventPayload
}

export type TelemetryEvent = TelemetryAppendedEvent
