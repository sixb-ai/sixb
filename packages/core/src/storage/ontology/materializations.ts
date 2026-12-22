import type { JsonValue } from "../../json"
import type {
  EditCommitResult,
  EffectiveLinkSnapshot,
  EffectiveObjectSnapshot,
  ExpectedLinkRevision,
  ExpectedLinkScopeRevision,
  ExpectedObjectRevision,
  LinkOverride,
  LinkSlotOverride,
  ObjectOverride,
  OntologyLinkRef,
  OntologyLinkScopeRef,
  OntologyObjectRef,
  ProjectionCommitResult,
  ProjectionSourceRef,
  TelemetryCommitResult,
  TelemetrySeriesRef,
} from "../../materialization/model"
import type { UniqueValueKind } from "../../ontology/unique-values"
import type { OntologyCommitRecord, OntologyCommitWrite } from "./commits"
import type { OntologyMaterializationEventDraft } from "./outbox"
import type { StoredSourceLinkAssertion, StoredSourceObjectAssertion } from "./sources"

export interface StoredObjectOverride {
  readonly ref: OntologyObjectRef
  readonly value: ObjectOverride
  /** Per-property Action/runtime edit time. Legacy rows fall back to `updatedAt`. */
  readonly editedAt?: Readonly<Record<string, string>>
  readonly lastCommitId: string
  readonly updatedAt: string
}

export interface StoredLinkOverride {
  readonly ref: OntologyLinkRef
  readonly value: LinkOverride
  readonly lastCommitId: string
  readonly updatedAt: string
}

export interface StoredLinkSlotOverride {
  readonly ref: OntologyLinkScopeRef
  /** `legacy-conflict` is migration state and is rejected only when read as cardinality-one. */
  readonly value: LinkSlotOverride | { readonly kind: "legacy-conflict" }
  readonly lastCommitId: string
  readonly updatedAt: string
}

export interface StoredTelemetryPoint {
  readonly series: TelemetrySeriesRef
  readonly value: JsonValue
  readonly unit?: string
  readonly at: string
  readonly lastCommitId: string
}

export interface ExpectedTimeseriesPointRevision {
  readonly series: TelemetrySeriesRef
  readonly at: string
  readonly lastCommitId: string | null
}

/** One value of a unique property, as the key core computes for it. */
export interface UniqueValueRef {
  readonly objectTypeId: string
  readonly propertyId: string
  readonly valueKey: string
}

/** A unique value and the object that gives it up or takes it. */
export interface ExactUniqueValueWrite extends UniqueValueRef {
  readonly primaryId: string
}

/**
 * A unique value an object takes, with how its key was computed. Storage refuses it unless the
 * property's stored values were prepared with that same key kind and version.
 */
export interface ExactUniqueValueClaim extends ExactUniqueValueWrite {
  readonly keyKind: UniqueValueKind
  readonly keyVersion: number
}

/** An object property whose value holds an artifact, nested anywhere in it. */
export interface ArtifactHolder {
  readonly objectTypeId: string
  readonly primaryId: string
  readonly propertyId: string
}

/** One artifact an object holds under one of its properties: a row of the holder index. */
export interface ExactArtifactHolderWrite extends ArtifactHolder {
  readonly artifactId: string
}

export interface MaterializationObjectState {
  readonly ref: OntologyObjectRef
  readonly source: StoredSourceObjectAssertion | null
  readonly override: StoredObjectOverride | null
  readonly effective: EffectiveObjectSnapshot | null
  readonly latestTelemetry: readonly StoredTelemetryPoint[]
}

export interface MaterializationLinkState {
  readonly ref: OntologyLinkRef
  readonly source: StoredSourceLinkAssertion | null
  readonly override: StoredLinkOverride | null
  readonly slotOverride: StoredLinkSlotOverride | null
  readonly effective: EffectiveLinkSnapshot | null
}

/** Revision of the complete effective `(source, linkId)` member set, for either cardinality. */
export interface MaterializationLinkScopeRevision {
  readonly source: OntologyObjectRef
  readonly linkId: string
  readonly effectiveCount: number
  readonly fingerprint: string
}

/** Cardinality-one slot state used while resolving managed and projected authority. */
export interface MaterializationLinkScopeState extends MaterializationLinkScopeRevision {
  /** Complete active source value for the link slot. */
  readonly sourceAssertion: StoredSourceLinkAssertion | null
  /** Managed slot authority; absence delegates to source authority. */
  readonly override: StoredLinkSlotOverride | null
  /** The single effective edge, if its endpoints are effective. */
  readonly effective: EffectiveLinkSnapshot | null
}

export interface MaterializationStatePage {
  readonly objects: readonly MaterializationObjectState[]
  readonly links: readonly MaterializationLinkState[]
  readonly linkScopes: readonly MaterializationLinkScopeState[]
  readonly points: readonly StoredTelemetryPoint[]
  /** The objects holding requested unique values; a value no object holds is left out. */
  readonly uniqueHolders?: readonly ExactUniqueValueWrite[]
}

/** The committed state of the objects, links and link slots one read names. */
export type MaterializationState = Pick<
  MaterializationStatePage,
  "objects" | "links" | "linkScopes"
>

export interface MaterializationStateRequestChunk {
  readonly objects: readonly OntologyObjectRef[]
  /**
   * Of `objects`, those read only to know whether they exist, as the target of a link. One found
   * absent stays so until the commit ends, even if the commit was to create it.
   */
  readonly existenceOnly?: readonly OntologyObjectRef[]
  readonly links: readonly OntologyLinkRef[]
  readonly linkScopes: readonly {
    readonly source: OntologyObjectRef
    readonly linkId: string
  }[]
  /**
   * Links read as they are, their ends left unlocked: the commit locked an object at one end of
   * each, which keeps them still.
   */
  readonly incidentLinks?: readonly OntologyLinkRef[]
  readonly points: readonly {
    readonly series: TelemetrySeriesRef
    readonly at: string
  }[]
  /** Unique values whose holders to read. */
  readonly uniqueValues?: readonly UniqueValueRef[]
}

/**
 * Which links around an object: those that exist, or those a source or an edit asserts, whether or
 * not both their ends exist.
 */
export type IncidentLinkKind = "effective" | "asserted"

export interface ListIncidentLinksInput {
  readonly session: MaterializationSession
  readonly kind: IncidentLinkKind
  readonly objects: readonly OntologyObjectRef[]
  /** The link of the first object this page starts after. */
  readonly after?: OntologyLinkRef | null
  /** The most links a page holds. */
  readonly limit: number
}

/** Links around some objects, one object after another. One between two of them can come twice. */
export interface IncidentLinkPage {
  readonly links: readonly OntologyLinkRef[]
  /** Where the next page starts, or null once every link is read. */
  readonly next: IncidentLinkPosition | null
}

/** Every object before this one has all its links read, and this one up to `after`. */
export interface IncidentLinkPosition {
  /** The object's place among those requested. */
  readonly object: number
  readonly after: OntologyLinkRef | null
}

/**
 * Provider-local opaque handle valid only for its creating transaction until commit or rollback.
 * Providers own the token and validate its identity/liveness (for example, through a WeakMap).
 */
export interface MaterializationSession {
  readonly providerToken: object
}

export interface ExpectedSourceRevision {
  readonly source: ProjectionSourceRef
  readonly lastCommitId: string | null
}

export interface MaterializationCasState {
  readonly sources: readonly ExpectedSourceRevision[]
  readonly objects: readonly ExpectedObjectRevision[]
  readonly links: readonly ExpectedLinkRevision[]
  readonly linkScopes: readonly ExpectedLinkScopeRevision[]
  readonly points: readonly ExpectedTimeseriesPointRevision[]
}

export interface MaterializationPlanHeader {
  /**
   * Core must fence Action/projection execution through the matching run facade on this same
   * transaction before opening the exact-plan session. Telemetry checkpoint writes recheck the
   * token before commit.
   */
  readonly commit: OntologyCommitWrite
  readonly expected: MaterializationCasState
}

export interface ExactObjectOverrideWrite {
  readonly ref: OntologyObjectRef
  readonly value: ObjectOverride
  readonly editedAt: Readonly<Record<string, string>>
  readonly expectedLastCommitId: string | null
  readonly lastCommitId: string
  readonly updatedAt: string
}

export interface ExactLinkOverrideWrite {
  readonly ref: OntologyLinkRef
  readonly value: LinkOverride
  readonly expectedLastCommitId: string | null
  readonly lastCommitId: string
  readonly updatedAt: string
}

export interface ExactObjectOverrideDelete {
  readonly ref: OntologyObjectRef
  readonly expectedLastCommitId: string
}

export interface ExactLinkOverrideDelete {
  readonly ref: OntologyLinkRef
  readonly expectedLastCommitId: string
}

export interface ExactLinkSlotOverrideWrite {
  readonly ref: OntologyLinkScopeRef
  readonly value: LinkSlotOverride
  readonly expectedLastCommitId: string | null
  readonly lastCommitId: string
  readonly updatedAt: string
}

export interface ExactLinkSlotOverrideDelete {
  readonly ref: OntologyLinkScopeRef
  readonly expectedLastCommitId: string
}

export interface ExactEffectiveObjectWrite {
  readonly row: EffectiveObjectSnapshot
  readonly expected: ExpectedObjectRevision
}

export interface ExactEffectiveLinkWrite {
  readonly row: EffectiveLinkSnapshot
  readonly expected: ExpectedLinkRevision
}

export interface ExactEffectiveObjectDelete {
  readonly ref: OntologyObjectRef
  readonly expected: Extract<ExpectedObjectRevision, { readonly exists: true }>
}

export interface ExactEffectiveLinkDelete {
  readonly ref: OntologyLinkRef
  readonly expected: Extract<ExpectedLinkRevision, { readonly exists: true }>
}

export interface ExactTimeseriesPointWrite {
  readonly point: StoredTelemetryPoint
  readonly expected: ExpectedTimeseriesPointRevision
}

export interface FinalizeMaterializationInput {
  readonly session: MaterializationSession
  readonly result: EditCommitResult | ProjectionCommitResult | TelemetryCommitResult
}

export interface ApplyMaterializationResult {
  readonly commit: OntologyCommitRecord
}

export interface StreamMaterializationStateInput {
  readonly session: MaterializationSession
  readonly requests: AsyncIterable<MaterializationStateRequestChunk>
  readonly pageRows: number
}

export interface ReadMaterializationStateInput {
  readonly projectId: string
  readonly objects: readonly OntologyObjectRef[]
  readonly links: readonly OntologyLinkRef[]
  /** Cardinality-one link slots. */
  readonly linkScopes: readonly OntologyLinkScopeRef[]
}

export type MaterializationWorkEntityKind = "object" | "link" | "point"

export interface MaterializationClassificationWorkRecord {
  readonly kind: "classification"
  readonly recordKey: string
  readonly entityKind: MaterializationWorkEntityKind
  readonly identityKey: string
}

export type MaterializationPlanWorkItem =
  | { readonly kind: "object-override-upsert"; readonly value: ExactObjectOverrideWrite }
  | { readonly kind: "object-override-delete"; readonly value: ExactObjectOverrideDelete }
  | { readonly kind: "link-override-upsert"; readonly value: ExactLinkOverrideWrite }
  | { readonly kind: "link-override-delete"; readonly value: ExactLinkOverrideDelete }
  | { readonly kind: "link-slot-override-upsert"; readonly value: ExactLinkSlotOverrideWrite }
  | { readonly kind: "link-slot-override-delete"; readonly value: ExactLinkSlotOverrideDelete }
  | { readonly kind: "object-upsert"; readonly value: ExactEffectiveObjectWrite }
  | { readonly kind: "object-delete"; readonly value: ExactEffectiveObjectDelete }
  | { readonly kind: "link-upsert"; readonly value: ExactEffectiveLinkWrite }
  | { readonly kind: "link-delete"; readonly value: ExactEffectiveLinkDelete }
  | { readonly kind: "point-upsert"; readonly value: ExactTimeseriesPointWrite }
  /** Drops the value's holder row if it still names this object; a missing row is no conflict. */
  | { readonly kind: "unique-value-release"; readonly value: ExactUniqueValueWrite }
  /** Rejects a value another object holds once every release of the commit has applied. */
  | { readonly kind: "unique-value-claim"; readonly value: ExactUniqueValueClaim }
  /** Drops the row; a missing one is no conflict. */
  | { readonly kind: "artifact-holder-delete"; readonly value: ExactArtifactHolderWrite }
  /** Adds the row; one already there is no conflict. */
  | { readonly kind: "artifact-holder-insert"; readonly value: ExactArtifactHolderWrite }

/**
 * Safe physical phases shared by the core planner and provider validation through
 * {@link materializationApplyPhase}.
 */
export type MaterializationApplyPhase = 0 | 1 | 2 | 3 | 4 | 5 | 6

export interface MaterializationPlanWorkRecord {
  readonly kind: "plan"
  readonly recordKey: string
  readonly applyPhase: MaterializationApplyPhase
  readonly sortKey: string
  readonly item: MaterializationPlanWorkItem
}

/**
 * Canonical physical apply phase for a plan work item kind. The application-layer work planner and
 * the provider's order validation both derive ordering from this single source so the two can never
 * drift apart. Kept in the neutral storage contract because storage must not import the materializer.
 */
export function materializationApplyPhase(
  kind: MaterializationPlanWorkItem["kind"]
): MaterializationApplyPhase {
  switch (kind) {
    case "object-override-upsert":
    case "object-override-delete":
    case "link-override-upsert":
    case "link-override-delete":
    case "link-slot-override-upsert":
    case "link-slot-override-delete":
    case "unique-value-release":
    case "artifact-holder-delete":
      return 0
    case "point-upsert":
      return 1
    case "link-delete":
      return 2
    case "object-delete":
      return 3
    case "object-upsert":
      return 4
    case "link-upsert":
      return 5
    // Last, after every release of the commit in any chunk: values can move between objects.
    case "unique-value-claim":
    case "artifact-holder-insert":
      return 6
  }
}

export interface MaterializationEventWorkRecord {
  readonly kind: "event"
  readonly recordKey: string
  readonly eventKindRank: number
  readonly sortKey: string
  readonly draft: OntologyMaterializationEventDraft
}

export type MaterializationWorkRecord =
  | MaterializationClassificationWorkRecord
  | MaterializationPlanWorkRecord
  | MaterializationEventWorkRecord

export interface StageMaterializationWorkInput {
  readonly session: MaterializationSession
  /** Insert-only and batch-atomic. Staging closes once vector changes stream or the plan applies. */
  readonly records: readonly MaterializationWorkRecord[]
}

export interface StreamMaterializationVectorChangesInput {
  readonly session: MaterializationSession
  /** Object types that declare vector profiles. */
  readonly objectTypeIds: readonly string[]
  readonly pageRows: number
}

export type MaterializationVectorChange = Extract<
  MaterializationPlanWorkItem,
  { readonly kind: "object-upsert" | "object-delete" }
>

export interface MaterializationVectorChangePage {
  readonly items: readonly MaterializationVectorChange[]
}

export interface ApplyMaterializationInput {
  readonly session: MaterializationSession
  /**
   * More work follows: the session drops what it applied and stages again, so a commit holds in
   * memory only the part it is writing. The last part applies without it. A telemetry append applies
   * whole, since its counts are checked against its work.
   */
  readonly continues?: boolean
}

export interface AppliedMaterialization {
  /** Outbox events this call wrote. A commit numbers its own from zero, one part after another. */
  readonly eventCount: number
}

/**
 * The object types a commit touches, apart by what it touches of them, so that one that runs alone
 * holds back only the commits it could disturb.
 */
export interface MaterializationTypeLocks {
  /** Types whose objects the commit reads or writes. */
  readonly objects: readonly string[]
  /** Types whose links, or whose objects' existence, it reads or writes. */
  readonly links: readonly string[]
}

/**
 * What a commit does to the objects it names; one named twice takes the stronger use.
 *
 * An object named here may be absent. The commit then does one of three things with its absence:
 *
 * - ends it, for an object it `creates`;
 * - relies on it, and may end it, for one it `mayCreate`;
 * - relies on it, for any other: what it writes holds only while the object stays absent.
 *
 * None may end an absence while another commit relies on it.
 */
export interface MaterializationObjectLocks {
  /** Read only to know whether they exist, as the target of a link. */
  readonly exists?: readonly OntologyObjectRef[]
  /** Written, or the source of a link that is. */
  readonly writes?: readonly OntologyObjectRef[]
  /**
   * Written, and brought into existence when they are absent. Two commits may name one object here:
   * they meet as they write it, or an edit of it that keeps it absent. A commit that leaves one
   * absent in the end reads it again, `existenceOnly`, and relies on its absence from then on.
   */
  readonly creates?: readonly OntologyObjectRef[]
  /** Written, and brought into existence or left absent, as what the commit finds decides. */
  readonly mayCreate?: readonly OntologyObjectRef[]
  readonly deletes?: readonly OntologyObjectRef[]
}

export interface LockMaterializationInput {
  readonly header: MaterializationPlanHeader
  readonly types: MaterializationTypeLocks
  /**
   * No other commit of these types runs beside this one: the last attempt of a commit others kept
   * overtaking.
   */
  readonly alone: boolean
  readonly objects?: MaterializationObjectLocks
  /** Unique values the commit expects no object to hold: none may take one until it ends. */
  readonly freeValues?: readonly UniqueValueRef[]
}

/**
 * Commits that overlap end as if they had run one after the other. A provider that runs several
 * at once gets there with locks, under READ COMMITTED: `lock` takes what the commit names, and a
 * session locks any other object before it reads it. What a commit read therefore stays as read
 * until it commits, what it found missing or free included, and a write whose row moved anyway
 * throws a `MaterializationConflictError`, which core retries.
 */
export interface OntologyMaterializationStorage {
  /**
   * Locks a commit's identity, its types and the objects it names until its transaction ends.
   * Called before the transaction reads anything these protect, its replay check included: another
   * attempt of the same commit waits here, then finds it committed. A provider that runs one write
   * transaction at a time has nothing to take.
   */
  lock(input: LockMaterializationInput): Promise<void>
  begin(input: MaterializationPlanHeader): Promise<MaterializationSession>
  streamState(input: StreamMaterializationStateInput): AsyncIterable<MaterializationStatePage>
  /**
   * A page of the links around some objects. It costs what it returns, however many links they
   * have, and locks nothing: `streamState` does, as it reads their state.
   */
  listIncidentLinks(input: ListIncidentLinksInput): Promise<IncidentLinkPage>
  /**
   * Reads the committed state of these objects, links and link slots in one consistent snapshot,
   * without a session: for callers that explain the current state instead of changing it, such as
   * lineage. Read-only. At most 1,000 refs in all; each distinct ref is read once and returned in
   * canonical ref order.
   */
  readState(input: ReadMaterializationStateInput): Promise<MaterializationState>
  stageWork(input: StageMaterializationWorkInput): Promise<void>
  /**
   * Staged object upserts and deletes that vector profiles must see before they apply: those of
   * `objectTypeIds`, and any other object that still holds a stored vector. Streams once, before
   * `apply`.
   */
  streamVectorChanges(
    input: StreamMaterializationVectorChangesInput
  ): AsyncIterable<MaterializationVectorChangePage>
  /**
   * Applies the staged plan in phase order and writes the staged events to the outbox in canonical
   * order. Once per session, before `finalize`.
   */
  apply(input: ApplyMaterializationInput): Promise<AppliedMaterialization>
  /**
   * Finalizes ontology-owned state only. Execution checkpoints remain owned by their run stores
   * and are coordinated by the Materializer through the enclosing Storage transaction.
   */
  finalize(input: FinalizeMaterializationInput): Promise<ApplyMaterializationResult>
}
