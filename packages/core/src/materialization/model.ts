import type { SixbFailure } from "../errors/types"
import type { EventOrigin } from "../events/envelope"
import type { PropertyChange, PropertyChangeMap } from "../events/property-changes"
import type { JsonValue } from "../json"
import type { ProjectionProtocolIdentity, ProjectionRunFailureCode } from "../projections/types"
import type { RecordActionRunInput } from "../storage/action-runs/types"
import type { UniqueValueRef } from "../storage/ontology/materializations"
import type { ObjectVectorWrite } from "./vectors"

export type { ProjectionProtocolIdentity } from "../projections/types"

export interface OntologyObjectRef {
  readonly objectTypeId: string
  readonly primaryId: string
}

export interface OntologyLinkRef {
  readonly source: OntologyObjectRef
  readonly linkId: string
  readonly target: OntologyObjectRef
}

/** Identity of the single value slot owned by a cardinality-one link. */
export interface OntologyLinkScopeRef {
  readonly source: OntologyObjectRef
  readonly linkId: string
}

export interface ProjectionSourceRef {
  readonly projectionId: string
}

export interface ProjectionExecution {
  readonly projectionRunId: string
  readonly executionToken: string
}

export interface PinnedDatasetVersion {
  readonly datasetId: string
  readonly versionId: string
  /** Canonical UTC ISO timestamp from immutable version metadata. */
  readonly createdAt: string
}

interface ProjectionMaterializationIdentityBase {
  readonly projectionId: string
  readonly datasetVersion: PinnedDatasetVersion
  /** The part of the ontology the projection reads, not the whole ontology. */
  readonly ontologyRevision: string
  readonly projectionRevision: string
  readonly ownershipHash: string
}

/** Immutable semantic identity pinned for the lifetime of one logical projection run. */
export type ProjectionMaterializationIdentity = ProjectionMaterializationIdentityBase &
  ProjectionProtocolIdentity

export type OntologyMaterializationOrigin = EventOrigin

export type ExpectedObjectRevision =
  | {
      readonly ref: OntologyObjectRef
      readonly exists: false
    }
  | {
      readonly ref: OntologyObjectRef
      readonly exists: true
      readonly version: number
      readonly lastCommitId: string
    }

export type ExpectedLinkRevision =
  | {
      readonly ref: OntologyLinkRef
      readonly exists: false
    }
  | {
      readonly ref: OntologyLinkRef
      readonly exists: true
      readonly lastCommitId: string
    }

export interface ExpectedLinkScopeRevision {
  readonly source: OntologyObjectRef
  readonly linkId: string
  /** Hash of the complete canonical effective scope, including the empty scope. */
  readonly fingerprint: string
}

export type OntologyEditOperation =
  | {
      readonly id: string
      readonly kind: "object.create" | "object.upsert"
      readonly ref: OntologyObjectRef
      readonly properties: Readonly<Record<string, JsonValue>>
    }
  | {
      readonly id: string
      readonly kind: "object.patch"
      readonly ref: OntologyObjectRef
      readonly set: Readonly<Record<string, JsonValue>>
      readonly unset: readonly string[]
      readonly reset: readonly string[]
    }
  | {
      readonly id: string
      readonly kind: "object.delete" | "object.restore"
      readonly ref: OntologyObjectRef
    }
  | {
      readonly id: string
      readonly kind: "link.upsert"
      readonly ref: OntologyLinkRef
      readonly properties?: Readonly<Record<string, JsonValue>>
    }
  | {
      readonly id: string
      readonly kind: "link.delete" | "link.reset"
      readonly ref: OntologyLinkRef
    }

interface BaseOntologyEditCommit {
  readonly operations: readonly OntologyEditOperation[]
}

interface AtomicOntologyEditCommit extends BaseOntologyEditCommit {
  readonly mode: "atomic"
  readonly vectorWrites?: readonly ObjectVectorWrite[]
  readonly expectedObjects: readonly ExpectedObjectRevision[]
  readonly expectedLinks: readonly ExpectedLinkRevision[]
  readonly expectedLinkScopes: readonly ExpectedLinkScopeRevision[]
  /**
   * Unique values no object held when the commit's author read them: another commit that gives
   * one to an object before this one ends makes it fail with an `expectation` conflict.
   */
  readonly expectedUnclaimedValues?: readonly UniqueValueRef[]
}

/** What a runtime commit's author could not see, which its operations must not reveal. */
interface RuntimeEditCommitAuthor {
  /**
   * Artifacts the commit's author may not change. An operation that gives one to an object it did
   * not hold is refused exactly as if the artifact did not exist, so a write never tells such an
   * artifact from a missing one. A value the object already holds is kept.
   */
  readonly unchangeableArtifactIds?: readonly string[]
}

export type OntologyEditCommit =
  | (AtomicOntologyEditCommit & {
      readonly source: {
        readonly kind: "action"
        readonly actionId: string
        readonly runId: string
      }
      /**
       * The run's terminal record, inserted in the commit's transaction so that its edits never
       * land without the run that made them.
       *
       * It is not part of the commit's intent: replaying the commit returns the stored commit and
       * inserts nothing, whatever record the replay carries.
       */
      readonly run: RecordActionRunInput
    })
  | (AtomicOntologyEditCommit &
      RuntimeEditCommitAuthor & {
        readonly source: { readonly kind: "runtime"; readonly requestId: string }
      })
  | (BaseOntologyEditCommit &
      RuntimeEditCommitAuthor & {
        readonly mode: "continue"
        readonly source: { readonly kind: "runtime"; readonly requestId: string }
        /**
         * Operation ids that apply as one unit, listed in application order.
         *
         * Continue mode isolates failures per operation, which would let one caller item commit its
         * earlier operations after a later one failed. Grouping restores the per-item promise: a
         * failure inside a group rolls back that group's earlier operations and reports every id in
         * it as failed. Ungrouped operations keep per-operation isolation.
         */
        readonly operationGroups?: readonly (readonly string[])[]
        /**
         * Objects as the commit's author read them. One that changed since fails the whole commit
         * with an `expectation` conflict, as in an atomic commit, rather than one operation.
         */
        readonly expectedObjects?: readonly ExpectedObjectRevision[]
      })

export type ProjectionEntityRef =
  | { readonly kind: "object"; readonly ref: OntologyObjectRef }
  | { readonly kind: "link"; readonly ref: OntologyLinkRef }

export type ProjectionSourceAssertion =
  | {
      readonly kind: "object"
      readonly ref: OntologyObjectRef
      readonly properties: Readonly<Record<string, JsonValue>>
      /** Canonical source-system update time. Presence after validation pins `mostRecent`. */
      readonly sourceUpdatedAt?: string
      /** Projected properties represented by an absence candidate in this source row. */
      readonly absentSourcePropertyIds?: readonly string[]
    }
  | {
      readonly kind: "link"
      readonly ref: OntologyLinkRef
      readonly properties?: Readonly<Record<string, JsonValue>>
    }

/** Complete ontology contribution of one logical projection row. */
export interface ProjectionSourceEntry {
  readonly root: ProjectionEntityRef
  readonly assertions: readonly ProjectionSourceAssertion[]
}

export interface ProjectionSourceDeletion {
  readonly root: ProjectionEntityRef
  readonly deleted: true
}

/** Exact committed source state against which a complete delta was calculated. */
export interface ProjectionSourceBase {
  readonly lastCommitId: string
}

export interface ProjectionSourceReplacement {
  readonly source: ProjectionSourceRef
  readonly datasetVersion: PinnedDatasetVersion
  readonly execution: ProjectionExecution
  /**
   * Without a base, every root of the version: the source loses those it does not name. With a
   * base, what changed since the version the source holds.
   */
  readonly entries: AsyncIterable<ProjectionSourceEntry | ProjectionSourceDeletion>
  readonly base?: ProjectionSourceBase
  /**
   * When the data of `datasetVersion` started being read from its source: the earliest start of
   * the sync runs it comes from, through every pipeline in between. Omitted when unknown. A
   * projection that removes what its dataset misses removes nothing an edit wrote after it.
   */
  readonly sourceReadAt?: string
  readonly signal?: AbortSignal
  /** Called after each commit of the replacement, which takes as many as its size asks for. */
  readonly onCommit?: (commit: ProjectionCommitResult) => void
}

interface ProjectionRunFinishBase {
  readonly source: ProjectionSourceRef
  readonly datasetVersion: PinnedDatasetVersion
  readonly execution: ProjectionExecution
  readonly finishedAt?: Date
}

export type ProjectionRunTerminalDecision =
  | {
      readonly protocol: "replacement"
      readonly status: "succeeded"
      readonly inputExhausted?: never
    }
  | {
      readonly protocol: "telemetry"
      readonly status: "succeeded"
      /** Explicit proof that the worker observed EOF for the immutable input version. */
      readonly inputExhausted: true
    }
  | {
      readonly protocol: ProjectionProtocolIdentity["protocol"]
      readonly status: "failed" | "cancelled"
      readonly error?: SixbFailure<ProjectionRunFailureCode>
      readonly inputExhausted?: never
    }
  | {
      readonly protocol: "replacement"
      /** A run of the same projection pinned to a later dataset version makes this one stale. */
      readonly status: "superseded"
      readonly error?: never
      readonly inputExhausted?: never
    }

/**
 * Queue-agnostic terminal decision for one fenced projection execution.
 *
 * For telemetry, terminal success is also the fenced acknowledgement that the worker observed
 * the pinned input's EOF.
 */
export type ProjectionRunFinishInput = ProjectionRunFinishBase & ProjectionRunTerminalDecision

export interface TelemetrySeriesRef {
  readonly object: OntologyObjectRef
  readonly propertyId: string
}

export interface TelemetryPointWrite {
  readonly series: TelemetrySeriesRef
  readonly value: JsonValue
  readonly unit?: string
  /** Canonical UTC ISO observation timestamp. */
  readonly at: string
}

export interface TelemetryAppend {
  readonly source:
    | { readonly kind: "runtime"; readonly requestId: string }
    | {
        readonly kind: "projection"
        readonly projection: ProjectionSourceRef
        readonly datasetVersion: PinnedDatasetVersion
        readonly execution: ProjectionExecution
        readonly batchOrdinal: number
        /**
         * Offset in the dataset version of the batch's first row; the run's checkpoint when
         * omitted. A run's first batch may start after rows the projection already applied.
         */
        readonly sourceRowOffset?: number
        /** Physical dataset rows consumed to produce this batch, including skipped rows. */
        readonly sourceRowCount: number
        /** Physical rows skipped because a required mapped value was blank. */
        readonly sourceRowsSkipped: number
        /** True when this batch consumed the final row of the immutable dataset version. */
        readonly inputExhausted: boolean
      }
  readonly points: readonly TelemetryPointWrite[]
}

export type MaterializationItemError =
  | {
      readonly code: "validation"
      readonly message: string
    }
  | {
      /** Another object of the type holds a value the item claims. */
      readonly code: "unique_violation"
      readonly message: string
      readonly objectTypeId: string
      readonly propertyId: string
    }

export interface EffectiveObjectSnapshot {
  readonly ref: OntologyObjectRef
  readonly properties: Readonly<Record<string, JsonValue>>
  readonly version: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly lastCommitId: string
}

export interface EffectiveLinkSnapshot {
  readonly ref: OntologyLinkRef
  readonly properties?: Readonly<Record<string, JsonValue>>
  readonly createdAt: string
  readonly updatedAt: string
  readonly lastCommitId: string
}

export type OntologyMaterializationPropertyChange = PropertyChange<JsonValue>
export type OntologyMaterializationPropertyChangeMap = Readonly<PropertyChangeMap<JsonValue>>

export type EffectiveObjectChange =
  | {
      readonly kind: "created"
      readonly ref: OntologyObjectRef
      readonly before: null
      readonly after: EffectiveObjectSnapshot
      readonly propertyChanges: OntologyMaterializationPropertyChangeMap
    }
  | {
      readonly kind: "updated"
      readonly ref: OntologyObjectRef
      readonly before: EffectiveObjectSnapshot
      readonly after: EffectiveObjectSnapshot
      readonly propertyChanges: OntologyMaterializationPropertyChangeMap
    }
  | {
      readonly kind: "deleted"
      readonly ref: OntologyObjectRef
      readonly before: EffectiveObjectSnapshot
      readonly after: null
      readonly propertyChanges: OntologyMaterializationPropertyChangeMap
    }

export type EffectiveLinkChange =
  | {
      readonly kind: "created"
      readonly ref: OntologyLinkRef
      readonly before: null
      readonly after: EffectiveLinkSnapshot
      readonly propertyChanges: OntologyMaterializationPropertyChangeMap
    }
  | {
      readonly kind: "updated"
      readonly ref: OntologyLinkRef
      readonly before: EffectiveLinkSnapshot
      readonly after: EffectiveLinkSnapshot
      readonly propertyChanges: OntologyMaterializationPropertyChangeMap
    }
  | {
      readonly kind: "deleted"
      readonly ref: OntologyLinkRef
      readonly before: EffectiveLinkSnapshot
      readonly after: null
      readonly propertyChanges: OntologyMaterializationPropertyChangeMap
    }

export type OntologyOperationOutcome =
  | {
      readonly id: string
      readonly ok: true
      /** Whether this operation changed durable authority; effective changes are separate. */
      readonly authority: "changed" | "unchanged"
      /** Present when a runtime object call needs its resulting effective object. */
      readonly object?: EffectiveObjectSnapshot
    }
  | {
      readonly id: string
      readonly ok: false
      /** Only produced by runtime `continue` mode; atomic semantic failures throw. */
      readonly error: MaterializationItemError
    }

export interface BaseCommitResult {
  readonly commitId: string
  readonly created: boolean
  readonly eventCount: number
  /** Canonical UTC ISO commit time, fixed when the commit was assigned its identity. */
  readonly committedAt: string
}

export interface EditCommitResult extends BaseCommitResult {
  readonly kind: "edit"
  readonly outcomes: readonly OntologyOperationOutcome[]
  readonly changes: {
    readonly objects: readonly EffectiveObjectChange[]
    /** Those the operations name, then those that came or went with an object, up to 5,000. */
    readonly links: readonly EffectiveLinkChange[]
    /** How many more came or went with an object. Each one has its event, like the others. */
    readonly omittedLinks?: number
  }
}

export interface ProjectionCommitResult extends BaseCommitResult {
  readonly kind: "projection"
}

export interface TelemetryCommitResult extends BaseCommitResult {
  readonly kind: "telemetry"
  readonly pointsCreated: number
  readonly pointsUpdated: number
  readonly pointsUnchanged: number
  readonly latestObjectsChanged: number
}

export type ObjectOverride =
  | {
      readonly kind: "create"
      readonly properties: Readonly<Record<string, JsonValue>>
    }
  | {
      readonly kind: "patch"
      readonly set: Readonly<Record<string, JsonValue>>
      readonly unset: readonly string[]
    }
  | { readonly kind: "delete" }

export type LinkOverride =
  | {
      readonly kind: "upsert"
      readonly properties?: Readonly<Record<string, JsonValue>>
    }
  | { readonly kind: "delete" }

/**
 * Managed authority for a link slot: the single-valued `(source, linkId)` identity of a
 * cardinality-one link.
 *
 * The target is part of the value, not the authority identity. A clear keeps the target that was
 * removed as an operation anchor so the existing target-shaped reset API remains deterministic;
 * it still suppresses every projected value in the scope.
 */
export type LinkSlotOverride =
  | {
      readonly kind: "set"
      readonly target: OntologyObjectRef
      readonly properties?: Readonly<Record<string, JsonValue>>
    }
  | {
      readonly kind: "clear"
      readonly target: OntologyObjectRef
    }
