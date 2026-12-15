import type { PropertyChangeOperation, PropertyChanges } from "../../events/property-changes"
import type { RuleProperties } from "../../events/rule-properties"
import type { JsonValue } from "../../json"
import type { StoredRuleValues } from "../../materialization/events"
import type {
  EffectiveLinkChange,
  EffectiveObjectChange,
  OntologyMaterializationPropertyChangeMap,
  TelemetryPointWrite,
} from "../../materialization/model"
import {
  linkRefSortKey,
  objectRefSortKey,
  telemetrySeriesSortKey,
} from "../../materialization/refs"
import type { OntologyMaterializationEventDraft } from "../../storage/ontology"
import { materializationEventKindOrdinal } from "../shared/identity"

export interface OrderedMaterializationEventDraft {
  readonly kindRank: number
  readonly sortKey: string
  readonly draft: OntologyMaterializationEventDraft
}

export function buildObjectMaterializationEventDraft(
  change: EffectiveObjectChange,
  rules: RuleProperties
): OrderedMaterializationEventDraft {
  return orderedDraft(objectRefSortKey(change.ref), buildObjectEventDraft(change, rules))
}

function buildObjectEventDraft(
  change: EffectiveObjectChange,
  rules: RuleProperties
): OntologyMaterializationEventDraft {
  const payload = {
    objectTypeId: change.ref.objectTypeId,
    primaryId: change.ref.primaryId,
    changes: operations(change.propertyChanges),
    ...ruleValues(
      rules.object(change.ref.objectTypeId),
      (change.after ?? change.before).properties,
      change
    ),
  }
  return { type: `object.${change.kind}`, payload }
}

export function buildLinkMaterializationEventDraft(
  change: EffectiveLinkChange,
  rules: RuleProperties
): OrderedMaterializationEventDraft {
  return orderedDraft(linkRefSortKey(change.ref), buildLinkEventDraft(change, rules))
}

function buildLinkEventDraft(
  change: EffectiveLinkChange,
  rules: RuleProperties
): OntologyMaterializationEventDraft {
  const { source, linkId, target } = change.ref
  const payload = {
    sourceTypeId: source.objectTypeId,
    sourceId: source.primaryId,
    linkId,
    targetTypeId: target.objectTypeId,
    targetId: target.primaryId,
    changes: operations(change.propertyChanges),
    ...ruleValues(
      rules.link(source.objectTypeId, linkId),
      (change.after ?? change.before).properties ?? {},
      change
    ),
  }
  return { type: `link.${change.kind}`, payload }
}

/** What each changed property's change was, in the key order the diff wrote them. */
function operations(changes: OntologyMaterializationPropertyChangeMap): PropertyChanges {
  const operations: Record<string, PropertyChangeOperation> = {}
  for (const [propertyId, change] of Object.entries(changes)) {
    operations[propertyId] = change.operation
  }
  return operations
}

/**
 * The rule properties' values the event stores: as the change left them, or as a deletion found
 * them, each unset one null; and an update's values before it, of those it updated or cleared.
 */
function ruleValues(
  read: readonly string[] | undefined,
  properties: Readonly<Record<string, JsonValue>>,
  change: EffectiveObjectChange | EffectiveLinkChange
): StoredRuleValues {
  if (read === undefined) return {}

  const values: Record<string, JsonValue> = {}
  for (const propertyId of read) values[propertyId] = properties[propertyId] ?? null
  if (change.kind !== "updated") return { values }

  let previous: Record<string, JsonValue> | undefined
  for (const propertyId of read) {
    const prior = change.propertyChanges[propertyId]
    if (prior === undefined || prior.operation === "created") continue

    previous ??= {}
    previous[propertyId] = prior.before
  }
  return previous === undefined ? { values } : { values, previous }
}

/** The points one commit appended to one series, which its one event summarizes. */
export interface TelemetrySeriesAppend {
  readonly count: number
  /** The earliest point's time; the newest point's is `latest.at`. */
  readonly from: string
  readonly latest: TelemetryPointWrite
}

export function buildTelemetryMaterializationEventDraft(
  append: TelemetrySeriesAppend
): OrderedMaterializationEventDraft {
  const { series, value, at, unit } = append.latest
  return orderedDraft(telemetrySeriesSortKey(series), {
    type: "telemetry.appended",
    payload: {
      objectTypeId: series.object.objectTypeId,
      objectId: series.object.primaryId,
      propertyId: series.propertyId,
      count: append.count,
      from: append.from,
      to: at,
      latest: { value, at, ...(unit === undefined ? {} : { unit }) },
    },
  })
}

function orderedDraft(
  sortKey: string,
  draft: OntologyMaterializationEventDraft
): OrderedMaterializationEventDraft {
  return {
    kindRank: materializationEventKindOrdinal(draft.type),
    sortKey,
    draft,
  }
}
