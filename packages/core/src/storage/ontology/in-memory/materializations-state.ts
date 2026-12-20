import { MaterializationConflictError } from "../../../materialization/errors"
import type {
  EffectiveLinkSnapshot,
  EffectiveObjectSnapshot,
  OntologyLinkRef,
} from "../../../materialization/model"
import type { ObjectLinkRow, ObjectRow } from "../../objects/types"
import type { TimeseriesPoint } from "../../timeseries/types"
import type {
  StoredLinkOverride,
  StoredLinkSlotOverride,
  StoredObjectOverride,
  StoredTelemetryPoint,
} from "../materializations"
import type {
  InMemoryOntologyState,
  InMemorySource,
  InMemoryStoredLinkOverride,
  InMemoryStoredLinkSlotOverride,
  InMemoryStoredObjectOverride,
} from "./shared-state"
import { projectEntityKey } from "./shared-state"

export function publicObjectOverride(
  value: InMemoryStoredObjectOverride | undefined
): StoredObjectOverride | null {
  if (!value) return null
  const { projectId: _, ...stored } = value
  return stored
}

export function publicLinkOverride(
  value: InMemoryStoredLinkOverride | undefined
): StoredLinkOverride | null {
  if (!value) return null
  const { projectId: _, ...stored } = value
  return stored
}

export function publicLinkSlotOverride(
  value: InMemoryStoredLinkSlotOverride | undefined
): StoredLinkSlotOverride | null {
  if (!value) return null
  const { projectId: _, ...stored } = value
  return stored
}

export function uniqueBy<T>(values: readonly T[], keyOf: (value: T) => string): T[] {
  return [...new Map(values.map((value) => [keyOf(value), structuredClone(value)])).values()]
}

export function objectSnapshot(row: ObjectRow): EffectiveObjectSnapshot {
  if (!row.lastCommitId)
    throw new MaterializationConflictError(
      "effective-state",
      `Effective object ${row.objectTypeId}:${row.primaryId} lacks materializer provenance.`
    )
  return {
    ref: { objectTypeId: row.objectTypeId, primaryId: row.primaryId },
    properties: structuredClone(row.properties) as EffectiveObjectSnapshot["properties"],
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastCommitId: row.lastCommitId,
  }
}

export function linkSnapshot(row: ObjectLinkRow): EffectiveLinkSnapshot {
  if (!row.lastCommitId)
    throw new MaterializationConflictError(
      "effective-state",
      `Effective link lacks materializer provenance.`
    )
  return {
    ref: linkRef(row),
    ...(row.properties
      ? { properties: structuredClone(row.properties) as EffectiveLinkSnapshot["properties"] }
      : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastCommitId: row.lastCommitId,
  }
}

export function linkRef(row: ObjectLinkRow): OntologyLinkRef {
  return {
    source: { objectTypeId: row.sourceTypeId, primaryId: row.sourceId },
    linkId: row.linkId,
    target: { objectTypeId: row.targetTypeId, primaryId: row.targetId },
  }
}

export function storedPoint(point: TimeseriesPoint): StoredTelemetryPoint {
  if (!point.lastCommitId)
    throw new MaterializationConflictError(
      "timeseries-point",
      "Telemetry point lacks materializer provenance."
    )
  return {
    series: {
      object: { objectTypeId: point.objectTypeId, primaryId: point.objectId },
      propertyId: point.propertyId,
    },
    value: structuredClone(point.value) as StoredTelemetryPoint["value"],
    ...(point.unit !== undefined ? { unit: point.unit } : {}),
    at: point.at.toISOString(),
    lastCommitId: point.lastCommitId,
  }
}

export function findSource(
  state: InMemoryOntologyState,
  projectId: string,
  projectionId: string
): InMemorySource | undefined {
  return state.sources.get(projectEntityKey(projectId, projectionId))
}
