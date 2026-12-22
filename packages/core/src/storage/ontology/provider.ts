import { createHash, randomUUID } from "node:crypto"
import { stableJsonStringify } from "../../json"
import {
  MaterializationConflictError,
  MaterializationValidationError,
} from "../../materialization/errors"
import type {
  EffectiveLinkSnapshot,
  ExpectedLinkRevision,
  ExpectedLinkScopeRevision,
  ExpectedObjectRevision,
  OntologyLinkRef,
  OntologyObjectRef,
  ProjectionEntityRef,
  ProjectionSourceAssertion,
} from "../../materialization/model"
import {
  linkRefKey,
  linkRefSortKey,
  linkScopeKey,
  linkScopeSortKey,
  objectRefKey,
  objectRefSortKey,
  projectionEntityKey,
} from "../../materialization/refs"
import type { OntologyCommitOriginSelector, OntologyCommitWrite } from "./commits"
import type {
  AppliedMaterialization,
  ApplyMaterializationInput,
  FinalizeMaterializationInput,
  MaterializationLinkScopeRevision,
  MaterializationPlanHeader,
  MaterializationSession,
  MaterializationWorkRecord,
  ReadMaterializationStateInput,
  StageMaterializationWorkInput,
  StoredLinkSlotOverride,
} from "./materializations"
import { assertNonblank, assertTimestamp } from "./provider-validation"
import { assertWorkRecord, materializationPlanKindRank, workUniquenessKey } from "./provider-work"
import type { ActiveOntologySource, OntologySourceRecord, WriteSourceChunkInput } from "./sources"

/**
 * Provider-neutral validation and ordering used by ontology storage implementations.
 *
 * @internal Repository storage providers only. Application code must use the capability contracts
 * from `@sixb/core/storage` instead.
 */

export { assertMaterializationHeader } from "./provider-header-validation"
export {
  type FoundIncidentLink,
  type IncidentLinkEnd,
  incidentLinkEnds,
  incidentLinkPage,
} from "./provider-incident-links"
export {
  assertNonblank,
  assertNonnegativeInteger,
  assertPositiveInteger,
  assertTimestamp,
  invalidCorrelation,
} from "./provider-validation"
export {
  assertPageRows,
  assertWorkRecord,
  type ClaimedOutboxDraft,
  claimedOutboxRows,
  compareEventWork,
  comparePlanWork,
  type ExactEffectiveWrites,
  type ExactOverrideWrites,
  type ExactTimeseriesWrites,
  type ExactUniqueValueWrites,
  type MaterializationPlanChunk,
  materializationChunkRows,
  materializationOutboxWrite,
  materializationPlanChunk,
  type OntologyOutboxWrite,
  type OutboxEventContext,
  uniquePropertyNotPrepared,
  uniqueValueViolation,
  workUniquenessKey,
} from "./provider-work"

export interface LinkScopeAccumulator {
  readonly source: OntologyObjectRef
  readonly linkId: string
  readonly hash: ReturnType<typeof createHash>
  effectiveCount: number
}

export function startScopeAccumulator(
  source: OntologyObjectRef,
  linkId: string
): LinkScopeAccumulator {
  const hash = createHash("sha256")
  hash.update("[")
  return {
    source: structuredClone(source),
    linkId,
    hash,
    effectiveCount: 0,
  }
}

export function appendScopeSnapshot(
  accumulator: LinkScopeAccumulator,
  snapshot: EffectiveLinkSnapshot
): void {
  if (accumulator.effectiveCount > 0) accumulator.hash.update(",")
  accumulator.hash.update(
    stableJsonStringify({
      ref: snapshot.ref,
      properties: snapshot.properties ?? {},
      lastCommitId: snapshot.lastCommitId,
    })
  )
  accumulator.effectiveCount += 1
}

export function finishScopeAccumulator(
  accumulator: LinkScopeAccumulator
): MaterializationLinkScopeRevision {
  accumulator.hash.update("]")
  return {
    source: accumulator.source,
    linkId: accumulator.linkId,
    effectiveCount: accumulator.effectiveCount,
    fingerprint: accumulator.hash.digest("hex"),
  }
}

export function linkSlotOverrideValue(
  value: unknown,
  scopeLabel: string
): StoredLinkSlotOverride["value"] {
  if (!isRecord(value) || typeof value.kind !== "string") {
    throw invalidLinkSlotOverride(scopeLabel)
  }
  if (value.kind === "legacy-conflict") {
    return { kind: "legacy-conflict" }
  }
  if (
    (value.kind !== "set" && value.kind !== "clear") ||
    !isRecord(value.target) ||
    typeof value.target.objectTypeId !== "string" ||
    value.target.objectTypeId.trim().length === 0 ||
    typeof value.target.primaryId !== "string" ||
    value.target.primaryId.trim().length === 0
  ) {
    throw invalidLinkSlotOverride(scopeLabel)
  }
  const target = {
    objectTypeId: value.target.objectTypeId,
    primaryId: value.target.primaryId,
  }
  if (value.kind === "clear") return { kind: "clear", target }
  if (value.properties === undefined) return { kind: "set", target }
  if (!isJsonObject(value.properties)) throw invalidLinkSlotOverride(scopeLabel)
  return { kind: "set", target, properties: structuredClone(value.properties) }
}

function invalidLinkSlotOverride(scopeLabel: string): MaterializationConflictError {
  return new MaterializationConflictError(
    "effective-state",
    `Cardinality-one link slot ${scopeLabel} contains an invalid stored override.`
  )
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isJsonObject(
  value: unknown
): value is Readonly<Record<string, import("../../json").JsonValue>> {
  return isRecord(value) && Object.values(value).every(isJsonValue)
}

function isJsonValue(value: unknown): value is import("../../json").JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true
  if (typeof value === "number") return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  return isRecord(value) && Object.values(value).every(isJsonValue)
}

export class ProviderMaterializationSessionState {
  readonly id = randomUUID()
  readonly providerToken = {}
  active = true
  /** Staging closes once vector changes stream or the plan applies. */
  workSealed = false
  vectorChangesStreamed = false
  applied = false
  appliedEventCount = 0

  constructor(
    readonly header: MaterializationPlanHeader,
    readonly transactionId: object
  ) {}

  publicSession(): MaterializationSession {
    return { providerToken: this.providerToken }
  }
}

/** Seals staging for the vector-change stream: once per session, before the plan applies. */
export function beginMaterializationVectorChanges(
  state: Pick<
    ProviderMaterializationSessionState,
    "workSealed" | "vectorChangesStreamed" | "applied"
  >
): void {
  if (state.vectorChangesStreamed || state.applied) {
    throw new MaterializationConflictError(
      "effective-state",
      "Materialization vector changes stream once per session, before the plan applies."
    )
  }
  state.vectorChangesStreamed = true
  state.workSealed = true
}

/** Seals staging for the apply step, whose last part comes once per session. */
export function beginMaterializationApply(
  state: Pick<ProviderMaterializationSessionState, "header" | "workSealed" | "applied">,
  input: Pick<ApplyMaterializationInput, "continues">
): void {
  if (state.applied) {
    throw new MaterializationConflictError(
      "effective-state",
      "A materialization plan applies once per session."
    )
  }
  if (input.continues && state.header.commit.intent.kind === "telemetry") {
    throw new MaterializationValidationError("A telemetry append applies whole.")
  }
  state.applied = true
  state.workSealed = true
}

/** Counts what an apply wrote. When more follows, staging opens again: the provider empties it. */
export function endMaterializationApply(
  state: Pick<
    ProviderMaterializationSessionState,
    "workSealed" | "vectorChangesStreamed" | "applied" | "appliedEventCount"
  >,
  input: Pick<ApplyMaterializationInput, "continues">,
  eventCount: number
): AppliedMaterialization {
  state.appliedEventCount += eventCount
  if (input.continues) {
    state.applied = false
    state.workSealed = false
    state.vectorChangesStreamed = false
  }
  return { eventCount }
}

/**
 * Tracks the materialization sessions owned by one storage transaction.
 *
 * Applying a chunk mutates authoritative tables before `finalize()` inserts the commit ledger row.
 * The transaction must therefore fail closed while any materialization session remains unfinished.
 */
export class ProviderMaterializationTransactionLifecycle {
  private readonly openSessions = new Set<object>()
  private active = true

  register(sessionToken: object): void {
    if (!this.active) {
      throw new MaterializationValidationError(
        "Cannot open a materialization session on an inactive storage transaction."
      )
    }
    this.openSessions.add(sessionToken)
  }

  complete(sessionToken: object): void {
    this.openSessions.delete(sessionToken)
  }

  assertCommittable(): void {
    if (this.openSessions.size === 0) return
    throw new MaterializationValidationError(
      `Storage transaction has ${this.openSessions.size} unfinished materialization session${
        this.openSessions.size === 1 ? "" : "s"
      }; every session returned by begin() must be finalized.`
    )
  }

  deactivate(): void {
    this.active = false
    this.openSessions.clear()
  }
}

export interface PreparedMaterializationWork {
  readonly record: MaterializationWorkRecord
  readonly uniqueKey: string
  readonly columns: ReturnType<typeof materializationWorkColumns>
}

export function prepareMaterializationWork(
  state: Pick<ProviderMaterializationSessionState, "header" | "workSealed">,
  input: StageMaterializationWorkInput
): readonly PreparedMaterializationWork[] {
  if (state.workSealed) {
    throw new MaterializationConflictError(
      "effective-state",
      "Materialization work cannot be staged once vector changes stream or the plan applies."
    )
  }
  const keys = new Set<string>()
  const uniqueKeys = new Set<string>()
  return input.records.map((record) => {
    assertWorkRecord(record, state.header)
    const uniqueKey = workUniquenessKey(record)
    if (keys.has(record.recordKey) || uniqueKeys.has(uniqueKey)) {
      throw duplicateMaterializationWork(record.recordKey)
    }
    keys.add(record.recordKey)
    uniqueKeys.add(uniqueKey)
    return { record, uniqueKey, columns: materializationWorkColumns(record) }
  })
}

export function assertMaterializationFinalizationCorrelation(
  state: Pick<ProviderMaterializationSessionState, "header" | "applied" | "appliedEventCount">,
  input: FinalizeMaterializationInput
): void {
  const { commit } = state.header
  const { result } = input
  if (!state.applied) {
    invalidMaterializationCorrelation("A materialization plan must apply before it finalizes.")
  }
  if (
    result.commitId !== commit.id ||
    result.kind !== commit.intent.kind ||
    result.committedAt !== commit.committedAt ||
    result.created !== true ||
    !Number.isSafeInteger(result.eventCount) ||
    result.eventCount < 0 ||
    result.eventCount !== state.appliedEventCount
  ) {
    invalidMaterializationCorrelation(
      "Materialization result does not correlate with its commit intent."
    )
  }
  if (commit.intent.kind === "edit") {
    if (result.kind !== "edit" || result.outcomes.length !== commit.intent.operationCount) {
      invalidMaterializationCorrelation("Edit result does not correlate with its operation count.")
    }
  }
}

function invalidMaterializationCorrelation(message: string): never {
  throw new MaterializationValidationError(message)
}

export function uniqueSorted<T>(
  values: readonly T[],
  identity: (value: T) => string,
  sortKey: (value: T) => string
): T[] {
  return [...new Map(values.map((value) => [identity(value), value])).values()].sort(
    (left, right) => sortKey(left).localeCompare(sortKey(right))
  )
}

/** The most refs one `readState` call may name, across objects, links and link slots. */
const MAX_MATERIALIZATION_STATE_READ_REFS = 1_000

/**
 * Validates a `readState` request and returns its distinct refs in canonical order: the order
 * every provider reads and returns them in.
 */
export function prepareMaterializationStateRead(
  input: ReadMaterializationStateInput
): ReadMaterializationStateInput {
  assertNonblank(input.projectId, "Materialization state project id")

  const refCount = input.objects.length + input.links.length + input.linkScopes.length
  if (refCount > MAX_MATERIALIZATION_STATE_READ_REFS) {
    throw new MaterializationValidationError(
      `A materialization state read names at most ${MAX_MATERIALIZATION_STATE_READ_REFS} refs; this one names ${refCount}. Split it into smaller reads.`
    )
  }

  return {
    projectId: input.projectId,
    objects: uniqueSorted(input.objects, objectRefKey, objectRefSortKey),
    links: uniqueSorted(input.links, linkRefKey, linkRefSortKey),
    linkScopes: uniqueSorted(
      input.linkScopes,
      (scope) => linkScopeKey(scope.source, scope.linkId),
      (scope) => linkScopeSortKey(scope.source, scope.linkId)
    ),
  }
}

export function sameNonnegativeCounts(actual: object, expected: object): boolean {
  const actualCounts = actual as Record<string, unknown>
  return Object.entries(expected).every(
    ([key, value]) =>
      typeof value === "number" &&
      Number.isSafeInteger(actualCounts[key]) &&
      actualCounts[key] === value &&
      value >= 0
  )
}

export function effectiveConflict(message: string): MaterializationConflictError {
  return new MaterializationConflictError("effective-state", message)
}

/**
 * Rejects a commit whose expected object no longer matches its current effective row.
 *
 * Every provider checks commit expectations through these helpers, so a failed expectation is always
 * the `expectation` conflict kind: an Action run reports exactly that kind as a read conflict.
 */
export function assertExpectedObjectRevision(
  current: { readonly version: number; readonly lastCommitId: string | null } | null,
  expected: ExpectedObjectRevision
): void {
  if (!expected.exists) {
    if (current) {
      throw expectationConflict(`Expected object ${objectRefKey(expected.ref)} to be absent.`)
    }
    return
  }
  if (
    !current ||
    current.version !== expected.version ||
    current.lastCommitId !== expected.lastCommitId
  ) {
    throw expectationConflict(`Expected object ${objectRefKey(expected.ref)} changed.`)
  }
}

/** `currentLastCommitId` is `undefined` when the link has no effective row. */
export function assertExpectedLinkRevision(
  currentLastCommitId: string | null | undefined,
  expected: ExpectedLinkRevision
): void {
  if (!expected.exists) {
    if (currentLastCommitId !== undefined) {
      throw expectationConflict(`Expected link ${linkRefKey(expected.ref)} to be absent.`)
    }
    return
  }
  if (currentLastCommitId === undefined || currentLastCommitId !== expected.lastCommitId) {
    throw expectationConflict(`Expected link ${linkRefKey(expected.ref)} changed.`)
  }
}

export function assertExpectedLinkScopeRevision(
  currentFingerprint: string | undefined,
  expected: ExpectedLinkScopeRevision
): void {
  if (currentFingerprint === expected.fingerprint) return
  throw expectationConflict(
    `Expected link scope changed for ${expected.source.objectTypeId}:${expected.source.primaryId}.${expected.linkId}.`
  )
}

function expectationConflict(message: string): MaterializationConflictError {
  return new MaterializationConflictError("expectation", message)
}

export function materializationWorkColumns(record: MaterializationWorkRecord): {
  readonly lane: "none" | "apply" | "event"
  readonly majorOrder: number
  readonly minorOrder: number
  readonly sortOne: string
  readonly sortTwo: string
} {
  if (record.kind === "plan") {
    return {
      lane: "apply",
      majorOrder: record.applyPhase,
      minorOrder: materializationPlanKindRank(record.item.kind),
      sortOne: record.sortKey,
      sortTwo: "",
    }
  }
  if (record.kind === "event") {
    return {
      lane: "event",
      majorOrder: record.eventKindRank,
      minorOrder: 0,
      sortOne: record.sortKey,
      sortTwo: "",
    }
  }
  return { lane: "none", majorOrder: 0, minorOrder: 0, sortOne: "", sortTwo: "" }
}

export function duplicateMaterializationWork(key?: string): MaterializationConflictError {
  return new MaterializationConflictError(
    "effective-state",
    key === undefined
      ? "Duplicate materialization work."
      : `Duplicate materialization work key '${key}'.`
  )
}

export function canonicalJson(value: unknown): string {
  return stableJsonStringify(value)
}

export function originColumns(origin: OntologyCommitWrite["origin"]): {
  readonly kind: string
  readonly runId: string | null
  readonly batchOrdinal: number | null
} {
  if (origin.kind === "action") {
    return { kind: "action", runId: origin.runId, batchOrdinal: null }
  }
  if (origin.kind === "projection") {
    return {
      kind: "projection",
      runId: origin.projectionRunId,
      batchOrdinal: origin.batchOrdinal ?? null,
    }
  }
  if (origin.kind === "telemetry" && origin.source.kind === "projection") {
    return {
      kind: "telemetry",
      runId: origin.source.projectionRunId,
      batchOrdinal: origin.source.batchOrdinal,
    }
  }
  return { kind: origin.kind, runId: null, batchOrdinal: null }
}

export function originWhere(origin: OntologyCommitOriginSelector): {
  readonly kind: string
  readonly runId: string
  readonly batchOrdinal: number | null
} {
  if (origin.kind === "action") {
    return { kind: origin.kind, runId: origin.actionRunId, batchOrdinal: null }
  }
  if (origin.kind === "projection") {
    return { kind: origin.kind, runId: origin.projectionRunId, batchOrdinal: null }
  }
  return {
    kind: origin.kind,
    runId: origin.projectionRunId,
    batchOrdinal: origin.batchOrdinal,
  }
}

export function objectRefFromColumns(row: {
  readonly object_type_id: string
  readonly primary_id: string
}): OntologyObjectRef {
  return { objectTypeId: row.object_type_id, primaryId: row.primary_id }
}

export function linkRefFromColumns(row: {
  readonly source_type_id: string
  readonly source_id: string
  readonly link_id: string
  readonly target_type_id: string
  readonly target_id: string
}): OntologyLinkRef {
  return {
    source: { objectTypeId: row.source_type_id, primaryId: row.source_id },
    linkId: row.link_id,
    target: { objectTypeId: row.target_type_id, primaryId: row.target_id },
  }
}

export function assertSourceProject(input: {
  readonly projectId: string
  readonly source: { readonly projectionId: string }
}): void {
  assertNonblank(input.projectId, "Source project id")
  assertNonblank(input.source.projectionId, "Source projection id")
}

export function sourceEntityColumns(entity: ProjectionEntityRef): {
  readonly objectTypeId: string | null
  readonly primaryId: string | null
  readonly sourceTypeId: string | null
  readonly sourcePrimaryId: string | null
  readonly linkId: string | null
  readonly targetTypeId: string | null
  readonly targetPrimaryId: string | null
} {
  if (entity.kind === "object") {
    return {
      objectTypeId: entity.ref.objectTypeId,
      primaryId: entity.ref.primaryId,
      sourceTypeId: null,
      sourcePrimaryId: null,
      linkId: null,
      targetTypeId: null,
      targetPrimaryId: null,
    }
  }
  return {
    objectTypeId: null,
    primaryId: null,
    sourceTypeId: entity.ref.source.objectTypeId,
    sourcePrimaryId: entity.ref.source.primaryId,
    linkId: entity.ref.linkId,
    targetTypeId: entity.ref.target.objectTypeId,
    targetPrimaryId: entity.ref.target.primaryId,
  }
}

/** The inverse of `projectionEntityKey`, for providers that store only the canonical key. */
export function sourceEntityFromKey(key: string): ProjectionEntityRef {
  const parts: unknown = JSON.parse(key)
  if (Array.isArray(parts) && parts.every((part) => typeof part === "string")) {
    if (parts[0] === "object" && parts.length === 3) {
      return { kind: "object", ref: { objectTypeId: parts[1]!, primaryId: parts[2]! } }
    }
    if (parts[0] === "link" && parts.length === 6) {
      return {
        kind: "link",
        ref: {
          source: { objectTypeId: parts[1]!, primaryId: parts[2]! },
          linkId: parts[3]!,
          target: { objectTypeId: parts[4]!, primaryId: parts[5]! },
        },
      }
    }
  }
  throw new MaterializationConflictError(
    "source-materialization",
    `Stored source key ${key} is not a canonical entity key.`
  )
}

/** What an assertion carries beyond its identity, or null when that is nothing. */
export function sourceAssertionPayload(
  assertion: ProjectionSourceAssertion
): Readonly<Record<string, unknown>> | null {
  const { kind: _kind, ref: _ref, ...payload } = assertion
  return Object.keys(payload).length === 0 ? null : payload
}

/** Rebuilds an assertion from its typed identity columns and its payload. */
export function sourceAssertionFromColumns(
  columns: {
    readonly entity_kind: "object" | "link"
    readonly object_type_id: string | null
    readonly primary_id: string | null
    readonly source_type_id: string | null
    readonly source_primary_id: string | null
    readonly link_id: string | null
    readonly target_type_id: string | null
    readonly target_primary_id: string | null
  },
  payload: unknown
): ProjectionSourceAssertion {
  const rest = (payload ?? {}) as Record<string, unknown>
  if (columns.entity_kind === "object") {
    return {
      kind: "object",
      ref: { objectTypeId: columns.object_type_id!, primaryId: columns.primary_id! },
      ...rest,
    } as ProjectionSourceAssertion
  }
  return {
    kind: "link",
    ref: {
      source: { objectTypeId: columns.source_type_id!, primaryId: columns.source_primary_id! },
      linkId: columns.link_id!,
      target: { objectTypeId: columns.target_type_id!, primaryId: columns.target_primary_id! },
    },
    ...rest,
  } as ProjectionSourceAssertion
}

function sourceConflict(message: string): MaterializationConflictError {
  return new MaterializationConflictError("source-materialization", message)
}

/** The versions a source holds values of: what it last held whole, and what runs applied since. */
export function activeSourceVersions(
  source: Pick<
    OntologySourceRecord,
    "source" | "datasetVersion" | "projectionRevision" | "applying"
  >
): ActiveOntologySource[] {
  const { datasetVersion, projectionRevision, applying } = source
  const { projectionId } = source.source
  // A source no run has finished only holds what its runs applied.
  const whole = applying?.first ? [] : [{ datasetVersion, projectionRevision }]
  const named = [...whole, ...(applying?.versions ?? [])].map((version) => ({
    source: { projectionId },
    datasetVersion: { ...version.datasetVersion },
    projectionRevision: version.projectionRevision,
  }))

  const earlier = applying?.earlierVersions
    ? [{ source: { projectionId }, datasetVersion: null }]
    : []
  return [...named, ...earlier]
}

/** A chunk after the one that opened its run found the source in other hands. */
export function assertSourceApplying(
  source: Pick<OntologySourceRecord, "applying"> | null | undefined,
  input: Pick<WriteSourceChunkInput, "source" | "projectionRunId">
): void {
  if (source?.applying?.projectionRunId === input.projectionRunId) return

  throw sourceConflict(
    `Source '${input.source.projectionId}' is not being applied by run '${input.projectionRunId}'.`
  )
}

export function assertSourceChunk(input: WriteSourceChunkInput): void {
  assertNonblank(input.projectId, "Source project id")
  assertNonblank(input.source.projectionId, "Source projection id")
  assertNonblank(input.projectionRunId, "Source projection run id")
  assertNonblank(input.commitId, "Source commit id")
  assertTimestamp(input.committedAt, "Source committedAt")

  const named = [...input.writes.map(({ root }) => root), ...input.deletes].map(projectionEntityKey)
  if (new Set(named).size !== named.length) {
    throw new MaterializationValidationError("A source chunk names one root twice.")
  }
  const unmatched = input.writes.find(
    ({ root, assertions }) =>
      !assertions.some((assertion) => projectionEntityKey(assertion) === projectionEntityKey(root))
  )
  if (unmatched) {
    throw new MaterializationValidationError("A source root must assert the entity it names.")
  }
}
