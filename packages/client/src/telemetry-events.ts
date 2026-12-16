/**
 * Telemetry overlay model (exported via `@sixb/client` and `/hooks`).
 *
 * A normalized "latest value" shape derived from a `telemetry.appended` event's newest point,
 * shared by `useLatest`/`useLatestByObject` and the apps that render live
 * telemetry. Previously copy-pasted byte-for-byte across every app's
 * `lib/telemetryEvents.ts`; it lives here once.
 */
import type { SixbEventOfType } from "./events-model"
import { decodeObjectId, encodeObjectId } from "./models"

export interface TelemetryUpdate {
  readonly type: "telemetryUpdate"
  readonly projectId: string
  readonly projectName: string
  readonly objectTypeId: string
  readonly objectId: string
  readonly propertyId: string
  readonly value: number | string | boolean
  readonly timestamp: string
  readonly quality: "good" | "uncertain" | "bad"
  readonly unit?: string
}

export function telemetryUpdateFromEvent(
  event: SixbEventOfType<"telemetry.appended">
): TelemetryUpdate {
  const { value, at, unit } = event.payload.latest
  return {
    type: "telemetryUpdate",
    projectId: event.projectId,
    projectName: event.projectId,
    objectTypeId: event.payload.objectTypeId,
    objectId: event.payload.objectId,
    propertyId: event.payload.propertyId,
    value: normalizeTelemetryValue(value),
    timestamp: at,
    quality: "good",
    unit,
  }
}

export function objectIdAliases(objectId: string): readonly string[] {
  const parsed = decodeObjectId(objectId)
  if (!parsed) return [objectId]

  return [objectId, parsed.primaryId, encodeObjectId(parsed.objectTypeId, parsed.primaryId)]
}

export function telemetryUpdateKey(
  projectId: string,
  objectId: string,
  propertyId: string
): string {
  return `${projectId}:${objectId}:${propertyId}`
}

function normalizeTelemetryValue(value: unknown): number | string | boolean {
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
    return value
  }

  if (value === null) {
    return "null"
  }

  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
