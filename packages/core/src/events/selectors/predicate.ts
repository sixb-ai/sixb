import type { PropertyChangeOperation } from "../property-changes"
import { scopeKeysForEvent } from "../scope"
import type { DomainEvent } from "../types"
import type { EventSelectorSpec } from "./types"

export function eventSelectorSpec(selector: EventSelectorSpec<unknown>): EventSelectorSpec {
  return {
    ...(selector.topic !== undefined ? { topic: selector.topic } : {}),
    ...(selector.types !== undefined ? { types: selector.types } : {}),
    ...(selector.objectTypeId !== undefined ? { objectTypeId: selector.objectTypeId } : {}),
    ...(selector.primaryId !== undefined ? { primaryId: selector.primaryId } : {}),
    ...(selector.propertyId !== undefined ? { propertyId: selector.propertyId } : {}),
    ...(selector.propertyOperation !== undefined
      ? { propertyOperation: selector.propertyOperation }
      : {}),
    ...(selector.linkId !== undefined ? { linkId: selector.linkId } : {}),
    ...(selector.datasetId !== undefined ? { datasetId: selector.datasetId } : {}),
    ...(selector.syncId !== undefined ? { syncId: selector.syncId } : {}),
    ...(selector.pipelineId !== undefined ? { pipelineId: selector.pipelineId } : {}),
    ...(selector.connectorId !== undefined ? { connectorId: selector.connectorId } : {}),
    ...(selector.runStatus !== undefined ? { runStatus: selector.runStatus } : {}),
    ...(selector.runId !== undefined ? { runId: selector.runId } : {}),
  }
}

export function buildEventSelectorPredicate(
  selector: EventSelectorSpec<unknown>
): (event: DomainEvent) => boolean {
  const filter = eventSelectorSpec(selector)

  return (event) => {
    if (filter.topic && event.topic !== filter.topic) return false
    if (filter.types && filter.types.length > 0 && !filter.types.includes(event.type)) return false

    const scope = scopeKeysForEvent(event)

    if (filter.objectTypeId !== undefined && scope.objectTypeId !== filter.objectTypeId)
      return false
    if (filter.primaryId !== undefined && scope.primaryId !== filter.primaryId) return false
    if (filter.linkId !== undefined && scope.linkId !== filter.linkId) return false
    if (filter.runId !== undefined && scope.runId !== filter.runId) return false
    if (filter.datasetId !== undefined && scope.datasetId !== filter.datasetId) return false
    if (filter.syncId !== undefined && scope.syncId !== filter.syncId) return false
    if (filter.pipelineId !== undefined && scope.pipelineId !== filter.pipelineId) return false
    if (filter.connectorId !== undefined && scope.connectorId !== filter.connectorId) return false
    if (filter.runStatus !== undefined && !matchesRunStatus(event, filter.runStatus)) return false

    if (!matchesPropertyChange(event, filter)) return false
    if (!matchesDatasetChange(event, filter)) return false

    return true
  }
}

/**
 * A dataset selector (`events.dataset(X).updated()`) matches the versions that change what the
 * dataset holds: its rows, or the lineage its markings are read from. A version that only records
 * new input versions or source ordering does not. Events stored before versions recorded either
 * count as changed.
 */
function matchesDatasetChange(event: DomainEvent, filter: EventSelectorSpec): boolean {
  if (event.type !== "dataset.version.committed" || !filter.types?.includes(event.type)) {
    return true
  }

  return event.payload.rowsChanged !== false || event.payload.lineageChanged !== false
}

function matchesRunStatus(
  event: DomainEvent,
  status: NonNullable<EventSelectorSpec["runStatus"]>
): boolean {
  return (
    (event.type === "sync.run.finished" || event.type === "pipeline.run.finished") &&
    event.payload.status === status
  )
}

function matchesPropertyChange(event: DomainEvent, filter: EventSelectorSpec): boolean {
  if (filter.propertyId === undefined) {
    return filter.propertyOperation === undefined
  }

  const operation = propertyOperation(event, filter.propertyId)
  if (operation === null) {
    const scope = scopeKeysForEvent(event)
    return filter.propertyOperation === undefined && scope.propertyId === filter.propertyId
  }

  return (
    operation !== undefined &&
    (filter.propertyOperation === undefined || operation === filter.propertyOperation)
  )
}

/**
 * How an object or link event changed a property: undefined when it did not. Null for any other
 * event, which names no property changes.
 */
function propertyOperation(
  event: DomainEvent,
  propertyId: string
): PropertyChangeOperation | undefined | null {
  return event.topic === "objects" || event.topic === "links"
    ? event.payload.changes[propertyId]
    : null
}
