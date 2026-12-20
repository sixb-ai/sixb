import {
  MaterializationValidationError,
  UniquePropertyNotPreparedError,
  UniqueValueViolationError,
} from "../../materialization/errors"
import { materializationEvent } from "../../materialization/event-envelopes"
import type { OntologyMaterializationEventCommit } from "../../materialization/events"
import { createEventId, materializationEventKindOrdinal } from "../../materialization/identity"
import type { OntologyLinkRef, OntologyObjectRef } from "../../materialization/model"
import { linkRefKey, objectRefKey, telemetryPointKey } from "../../materialization/refs"
import type { OntologyCommitWrite } from "./commits"
import {
  type ExactArtifactHolderWrite,
  type ExactEffectiveLinkDelete,
  type ExactEffectiveLinkWrite,
  type ExactEffectiveObjectDelete,
  type ExactEffectiveObjectWrite,
  type ExactLinkOverrideDelete,
  type ExactLinkOverrideWrite,
  type ExactLinkSlotOverrideDelete,
  type ExactLinkSlotOverrideWrite,
  type ExactObjectOverrideDelete,
  type ExactObjectOverrideWrite,
  type ExactTimeseriesPointWrite,
  type ExactUniqueValueClaim,
  type ExactUniqueValueWrite,
  type MaterializationEventWorkRecord,
  type MaterializationPlanHeader,
  type MaterializationPlanWorkItem,
  type MaterializationPlanWorkRecord,
  type MaterializationWorkRecord,
  materializationApplyPhase,
  type UniqueValueRef,
} from "./materializations"
import type { ClaimedOntologyOutboxRow, OntologyMaterializationEventDraft } from "./outbox"
import { assertTimestamp, invalidCorrelation } from "./provider-validation"

export { invalidCorrelation } from "./provider-validation"

export function assertPageRows(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new MaterializationValidationError("Materialization page size must be positive.")
}

export function materializationChunkRows(chunk: MaterializationPlanChunk): number {
  return (
    chunk.overrides.objects.upserts.length +
    chunk.overrides.objects.deletes.length +
    chunk.overrides.links.edges.upserts.length +
    chunk.overrides.links.edges.deletes.length +
    chunk.overrides.links.slots.upserts.length +
    chunk.overrides.links.slots.deletes.length +
    chunk.effective.objectUpserts.length +
    chunk.effective.objectDeletes.length +
    chunk.effective.linkUpserts.length +
    chunk.effective.linkDeletes.length +
    chunk.timeseries.pointUpserts.length +
    chunk.unique.releases.length +
    chunk.unique.claims.length +
    chunk.artifactHolders.deletes.length +
    chunk.artifactHolders.inserts.length +
    chunk.outbox.length
  )
}

export interface ExactOverrideWrites {
  readonly objects: {
    readonly upserts: readonly ExactObjectOverrideWrite[]
    readonly deletes: readonly ExactObjectOverrideDelete[]
  }
  readonly links: {
    readonly edges: {
      readonly upserts: readonly ExactLinkOverrideWrite[]
      readonly deletes: readonly ExactLinkOverrideDelete[]
    }
    readonly slots: {
      readonly upserts: readonly ExactLinkSlotOverrideWrite[]
      readonly deletes: readonly ExactLinkSlotOverrideDelete[]
    }
  }
}

export interface ExactEffectiveWrites {
  readonly objectUpserts: readonly ExactEffectiveObjectWrite[]
  readonly objectDeletes: readonly ExactEffectiveObjectDelete[]
  readonly linkUpserts: readonly ExactEffectiveLinkWrite[]
  readonly linkDeletes: readonly ExactEffectiveLinkDelete[]
}

export interface ExactTimeseriesWrites {
  readonly pointUpserts: readonly ExactTimeseriesPointWrite[]
}

/** A chunk holds one phase, so releases and claims never share one. */
export interface ExactUniqueValueWrites {
  readonly releases: readonly ExactUniqueValueWrite[]
  readonly claims: readonly ExactUniqueValueClaim[]
}

/** The rows of the artifact holder index a chunk drops and adds, each in its own phase. */
export interface ExactArtifactHolderWrites {
  readonly deletes: readonly ExactArtifactHolderWrite[]
  readonly inserts: readonly ExactArtifactHolderWrite[]
}

/** Plan items and outbox writes of one bounded provider write, grouped by table. */
export interface MaterializationPlanChunk {
  readonly overrides: ExactOverrideWrites
  readonly effective: ExactEffectiveWrites
  readonly timeseries: ExactTimeseriesWrites
  readonly unique: ExactUniqueValueWrites
  readonly artifactHolders: ExactArtifactHolderWrites
  readonly outbox: readonly OntologyOutboxWrite[]
}

/** Groups staged plan items, already in apply order, and outbox writes into one provider write. */
export function materializationPlanChunk(
  items: readonly MaterializationPlanWorkItem[],
  outbox: readonly OntologyOutboxWrite[] = []
): MaterializationPlanChunk {
  const chunk = {
    overrides: {
      objects: {
        upserts: [] as ExactObjectOverrideWrite[],
        deletes: [] as ExactObjectOverrideDelete[],
      },
      links: {
        edges: {
          upserts: [] as ExactLinkOverrideWrite[],
          deletes: [] as ExactLinkOverrideDelete[],
        },
        slots: {
          upserts: [] as ExactLinkSlotOverrideWrite[],
          deletes: [] as ExactLinkSlotOverrideDelete[],
        },
      },
    },
    effective: {
      objectUpserts: [] as ExactEffectiveObjectWrite[],
      objectDeletes: [] as ExactEffectiveObjectDelete[],
      linkUpserts: [] as ExactEffectiveLinkWrite[],
      linkDeletes: [] as ExactEffectiveLinkDelete[],
    },
    timeseries: { pointUpserts: [] as ExactTimeseriesPointWrite[] },
    unique: {
      releases: [] as ExactUniqueValueWrite[],
      claims: [] as ExactUniqueValueClaim[],
    },
    artifactHolders: {
      deletes: [] as ExactArtifactHolderWrite[],
      inserts: [] as ExactArtifactHolderWrite[],
    },
    outbox,
  }
  for (const item of items) {
    switch (item.kind) {
      case "object-override-upsert":
        chunk.overrides.objects.upserts.push(item.value)
        break
      case "object-override-delete":
        chunk.overrides.objects.deletes.push(item.value)
        break
      case "link-override-upsert":
        chunk.overrides.links.edges.upserts.push(item.value)
        break
      case "link-override-delete":
        chunk.overrides.links.edges.deletes.push(item.value)
        break
      case "link-slot-override-upsert":
        chunk.overrides.links.slots.upserts.push(item.value)
        break
      case "link-slot-override-delete":
        chunk.overrides.links.slots.deletes.push(item.value)
        break
      case "object-upsert":
        chunk.effective.objectUpserts.push(item.value)
        break
      case "object-delete":
        chunk.effective.objectDeletes.push(item.value)
        break
      case "link-upsert":
        chunk.effective.linkUpserts.push(item.value)
        break
      case "link-delete":
        chunk.effective.linkDeletes.push(item.value)
        break
      case "point-upsert":
        chunk.timeseries.pointUpserts.push(item.value)
        break
      case "unique-value-release":
        chunk.unique.releases.push(item.value)
        break
      case "unique-value-claim":
        chunk.unique.claims.push(item.value)
        break
      case "artifact-holder-delete":
        chunk.artifactHolders.deletes.push(item.value)
        break
      case "artifact-holder-insert":
        chunk.artifactHolders.inserts.push(item.value)
        break
    }
  }
  return chunk
}

/**
 * One outbox row: a staged event draft at its commit ordinal. The draft is all a provider stores
 * of the event; the commit's own row holds the context every event of that commit shares.
 */
export interface OntologyOutboxWrite {
  readonly id: string
  readonly commitOrdinal: number
  readonly event: OntologyMaterializationEventDraft
  /** The commit time: an event is due, and ordered, from the moment its commit is. */
  readonly createdAt: string
}

/** The outbox write of a staged event draft at its commit ordinal. */
export function materializationOutboxWrite(
  commit: Pick<OntologyCommitWrite, "projectId" | "id" | "committedAt">,
  event: OntologyMaterializationEventDraft,
  commitOrdinal: number
): OntologyOutboxWrite {
  return {
    id: createEventId(commit.projectId, commit.id, commitOrdinal),
    commitOrdinal,
    event,
    createdAt: commit.committedAt,
  }
}

/** A claimed outbox row as a provider reads it back: its draft and its commit's id. */
export interface ClaimedOutboxDraft extends Omit<ClaimedOntologyOutboxRow, "envelope"> {
  readonly id: string
  readonly commitId: string
  readonly event: OntologyMaterializationEventDraft
}

/** The commit an event belongs to, and the correlation id of the execution it ran under. */
export interface OutboxEventContext {
  readonly commit: OntologyMaterializationEventCommit
  readonly correlationId: string
}

/**
 * Claimed rows with their events rebuilt from their commits and executions. Both outlive their
 * events, so a missing one is corrupt storage, not a retryable state.
 */
export function claimedOutboxRows(
  rows: readonly ClaimedOutboxDraft[],
  contextOf: (commitId: string) => OutboxEventContext | undefined
): ClaimedOntologyOutboxRow[] {
  return rows.map(({ id, commitId, event, ...row }) => {
    const context = contextOf(commitId)
    if (!context) {
      throw new Error(`[Sixb] Ontology outbox event '${id}' has no commit '${commitId}'.`)
    }
    return {
      ...row,
      envelope: materializationEvent(event, id, context.commit, context.correlationId),
    }
  })
}

/**
 * The error for a unique value `claimant` takes while `holder` keeps it. Two claimants of one value
 * in the same commit report each other.
 */
export function uniqueValueViolation(
  value: Pick<UniqueValueRef, "objectTypeId" | "propertyId">,
  holderPrimaryId: string,
  claimantPrimaryId: string
): UniqueValueViolationError {
  return new UniqueValueViolationError(
    value.objectTypeId,
    value.propertyId,
    holderPrimaryId,
    claimantPrimaryId
  )
}

/** The error for a claim on a property whose stored values were not prepared with its key. */
export function uniquePropertyNotPrepared(
  value: Pick<UniqueValueRef, "objectTypeId" | "propertyId">
): UniquePropertyNotPreparedError {
  return new UniquePropertyNotPreparedError(value.objectTypeId, value.propertyId)
}

export function assertWorkRecord(
  record: MaterializationWorkRecord,
  header: MaterializationPlanHeader
): void {
  if (record.recordKey.trim().length === 0) {
    throw new MaterializationValidationError("Materialization work key must be nonblank.")
  }
  if (record.kind === "plan") {
    if (!/^[0-9a-f]+$/.test(record.sortKey) || !planPhaseMatches(record)) {
      throw new MaterializationValidationError("Materialization plan work has an invalid order.")
    }
    assertPlanItemCorrelation(record.item, header.commit)
    return
  }
  if (record.kind === "event") {
    if (
      !/^[0-9a-f]+$/.test(record.sortKey) ||
      !Number.isSafeInteger(record.eventKindRank) ||
      record.eventKindRank < 0 ||
      record.eventKindRank !== materializationEventKindOrdinal(record.draft.type)
    ) {
      throw new MaterializationValidationError("Materialization event work is invalid.")
    }
    return
  }
  if (record.kind === "classification" && record.identityKey.trim().length === 0) {
    throw new MaterializationValidationError("Materialization classification identity is invalid.")
  }
}

export function workUniquenessKey(record: MaterializationWorkRecord): string {
  switch (record.kind) {
    case "classification":
      return `classification:${record.entityKind}:${record.identityKey}`
    case "plan":
      return `plan:${record.item.kind}:${record.sortKey}`
    case "event":
      return `event:${record.eventKindRank}:${record.sortKey}`
  }
}

export function comparePlanWork(
  left: MaterializationPlanWorkRecord,
  right: MaterializationPlanWorkRecord
): number {
  return (
    left.applyPhase - right.applyPhase ||
    materializationPlanKindRank(left.item.kind) - materializationPlanKindRank(right.item.kind) ||
    left.sortKey.localeCompare(right.sortKey) ||
    left.recordKey.localeCompare(right.recordKey)
  )
}

/** Canonical order of plan item kinds within an apply phase; providers store it with the work. */
export function materializationPlanKindRank(kind: MaterializationPlanWorkItem["kind"]): number {
  switch (kind) {
    case "object-override-upsert":
      return 0
    case "object-override-delete":
      return 1
    case "link-override-upsert":
      return 2
    case "link-override-delete":
      return 3
    case "link-slot-override-upsert":
      return 4
    case "link-slot-override-delete":
      return 5
    case "point-upsert":
      return 6
    case "link-delete":
      return 7
    case "object-delete":
      return 8
    case "object-upsert":
      return 9
    case "link-upsert":
      return 10
    case "unique-value-release":
      return 11
    case "unique-value-claim":
      return 12
    case "artifact-holder-delete":
      return 13
    case "artifact-holder-insert":
      return 14
  }
}

export function compareEventWork(
  left: MaterializationEventWorkRecord,
  right: MaterializationEventWorkRecord
): number {
  return (
    left.eventKindRank - right.eventKindRank ||
    left.sortKey.localeCompare(right.sortKey) ||
    left.recordKey.localeCompare(right.recordKey)
  )
}

function planPhaseMatches(record: MaterializationPlanWorkRecord): boolean {
  // Validate the submitted phase against the neutral contract's canonical mapping so a provider
  // still rejects a mis-ordered record without re-encoding the phase table here.
  return record.applyPhase === materializationApplyPhase(record.item.kind)
}

function assertPlanItemCorrelation(
  item: MaterializationPlanWorkItem,
  commit: MaterializationPlanHeader["commit"]
): void {
  switch (item.kind) {
    case "object-override-upsert":
      assertCommitWriteCorrelation(
        item.value.lastCommitId,
        item.value.updatedAt,
        commit,
        "Object override"
      )
      return
    case "object-override-delete":
      return
    case "link-override-upsert":
      assertCommitWriteCorrelation(
        item.value.lastCommitId,
        item.value.updatedAt,
        commit,
        "Link override"
      )
      return
    case "link-override-delete":
      return
    case "object-upsert":
      assertObjectRefEqual(item.value.row.ref, item.value.expected.ref, "Effective object upsert")
      assertCommitWriteCorrelation(
        item.value.row.lastCommitId,
        item.value.row.updatedAt,
        commit,
        "Effective object"
      )
      return
    case "object-delete":
      assertObjectRefEqual(item.value.ref, item.value.expected.ref, "Effective object delete")
      return
    case "link-upsert":
      assertLinkRefEqual(item.value.row.ref, item.value.expected.ref, "Effective link upsert")
      assertCommitWriteCorrelation(
        item.value.row.lastCommitId,
        item.value.row.updatedAt,
        commit,
        "Effective link"
      )
      return
    case "link-delete":
      assertLinkRefEqual(item.value.ref, item.value.expected.ref, "Effective link delete")
      return
    case "point-upsert":
      assertPointWriteCorrelation(item.value, commit)
      return
    case "unique-value-release":
      assertUniqueValueWrite(item.value)
      return
    case "unique-value-claim":
      assertUniqueValueWrite(item.value)
      if (!Number.isSafeInteger(item.value.keyVersion) || !isNonblank(item.value.keyKind)) {
        invalidCorrelation("Unique value claim must name how its key was computed.")
      }
      return
    case "artifact-holder-delete":
    case "artifact-holder-insert":
      assertArtifactHolderWrite(item.value)
      return
  }
}

function assertArtifactHolderWrite(value: ExactArtifactHolderWrite): void {
  if (
    !isNonblank(value.artifactId) ||
    !isNonblank(value.objectTypeId) ||
    !isNonblank(value.primaryId) ||
    !isNonblank(value.propertyId)
  ) {
    invalidCorrelation("Artifact holder write must name its artifact, object and property.")
  }
}

function assertUniqueValueWrite(value: ExactUniqueValueWrite): void {
  if (
    !isNonblank(value.objectTypeId) ||
    !isNonblank(value.propertyId) ||
    !isNonblank(value.primaryId) ||
    typeof value.valueKey !== "string"
  ) {
    invalidCorrelation("Unique value write must name its type, property, value and object.")
  }
}

function isNonblank(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0
}

function assertPointWriteCorrelation(
  value: ExactTimeseriesPointWrite,
  commit: MaterializationPlanHeader["commit"]
): void {
  if (
    telemetryPointKey(value.point.series, value.point.at) !==
    telemetryPointKey(value.expected.series, value.expected.at)
  ) {
    invalidCorrelation("Timeseries point write does not match its expected identity.")
  }
  assertTimestamp(value.point.at, "Timeseries point timestamp")
  if (value.point.lastCommitId !== commit.id) {
    invalidCorrelation("Timeseries point last commit id does not match its session commit.")
  }
}

function assertCommitWriteCorrelation(
  lastCommitId: string,
  updatedAt: string,
  commit: MaterializationPlanHeader["commit"],
  label: string
): void {
  if (lastCommitId !== commit.id || updatedAt !== commit.committedAt) {
    invalidCorrelation(`${label} provenance does not match its session commit.`)
  }
}

function assertObjectRefEqual(
  left: OntologyObjectRef,
  right: OntologyObjectRef,
  label: string
): void {
  if (objectRefKey(left) !== objectRefKey(right)) {
    invalidCorrelation(`${label} row and expected references differ.`)
  }
}

function assertLinkRefEqual(left: OntologyLinkRef, right: OntologyLinkRef, label: string): void {
  if (linkRefKey(left) !== linkRefKey(right)) {
    invalidCorrelation(`${label} row and expected references differ.`)
  }
}
