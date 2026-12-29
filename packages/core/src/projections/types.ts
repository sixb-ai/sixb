import type { SixbErrorCode } from "../errors/types"

/** Error codes a projection run can persist and expose through its public contract. */
export const PROJECTION_RUN_FAILURE_CODES = [
  "internal.unexpected",
  "runtime.cancelled",
  "queue.enqueue_failed",
  "projection.execution_failed",
  "storage.unavailable",
] as const satisfies readonly [SixbErrorCode, ...SixbErrorCode[]]

export type ProjectionRunFailureCode = (typeof PROJECTION_RUN_FAILURE_CODES)[number]

/**
 * Lowered, serializable definition interfaces for projection DSL.
 *
 * These are the runtime-inspectable data structures that projection builders
 * lower into. They use plain string ids (no tokens, no methods) so they can
 * be stored, serialized, and introspected by tooling.
 */

/**
 * Describes how a foreign key column in a dataset resolves to a link target.
 *
 * The source can be either a projected source property or a raw dataset field.
 * Its value equals the target object's primary property value, creating an
 * implicit link between source and target.
 *
 * `targetObjectTypeId` declares the concrete target type for this projection.
 * It must be the same type or a subtype (via `extends`) of the link's declared
 * target at the ontology level. Validation of the subtype relationship happens
 * at Sixb startup (Increment 7), not at DSL build time.
 */
export interface ForeignKeyDescriptor {
  readonly linkId: string
  /** Object property holding the target id. Mutually exclusive with sourceField. */
  readonly sourcePropertyId?: string
  /** Dataset column holding the target id. Mutually exclusive with sourcePropertyId. */
  readonly sourceField?: string
  readonly targetObjectTypeId: string
}

/** What a column mapped to a `ref.user()` property identifies its member by. */
export type ProjectionUserKey = "email" | "id"

/** Resolves competing source-projection and managed-edit values for projected properties. */
export type SourceEditConflictResolution =
  | { readonly strategy: "editsWin" }
  | { readonly strategy: "mostRecent"; readonly sourceTimestamp: string }

/**
 * What an object projection does with an object an Action created once its dataset no longer
 * holds it. `remove`: the object is removed, as an object the projection created would be.
 */
export type ObjectProjectionMissingPolicy = "remove"

/**
 * Lowered, serializable definition for projecting a dataset into object instances.
 *
 * Each row contributes one complete object root to an authoritative replacement snapshot, with
 * properties mapped from dataset columns to object type properties. Duplicate roots are rejected.
 * FK links are resolved from source property or dataset field values to target object primary
 * values.
 */
export interface ObjectProjectionDefinition {
  readonly _tag: "ObjectProjectionDefinition"
  readonly id: string
  readonly objectTypeId: string
  readonly datasetId: string
  /** Maps object type property id -> dataset column name. */
  readonly properties: Readonly<Record<string, string>>
  /**
   * The `ref.user()` properties whose column names a member: property id -> what the column holds.
   * The property stores that member's reference. Omitted when the projection maps no users.
   */
  readonly users?: Readonly<Record<string, ProjectionUserKey>>
  /**
   * The `ref.group()` properties, single or lists, whose column holds group ids. Omitted when the
   * projection maps no groups.
   */
  readonly groups?: readonly string[]
  /** Maps link id -> FK descriptor. Empty `{}` when no FK links are projected. */
  readonly links: Readonly<Record<string, ForeignKeyDescriptor>>
  /** Defaults to `editsWin` when omitted by a legacy lowered definition. */
  readonly conflictResolution?: SourceEditConflictResolution
  /**
   * Set by `.whenMissing()`. Omitted, an object an Action created stays until it is deleted, even
   * when the dataset never holds it.
   */
  readonly missing?: ObjectProjectionMissingPolicy
}

/**
 * Lowered, serializable definition for projecting a join dataset into link instances.
 *
 * Each row in the join dataset contributes one complete link root to an authoritative replacement
 * snapshot, identified by its source, link id, and target. Duplicate roots are rejected.
 */
export interface LinkProjectionDefinition {
  readonly _tag: "LinkProjectionDefinition"
  readonly id: string
  readonly linkId: string
  readonly sourceObjectTypeId: string
  readonly targetObjectTypeId: string
  readonly datasetId: string
  /** Dataset column holding the source object's primary property value. */
  readonly sourceField: string
  /** Dataset column holding the target object's primary property value. */
  readonly targetField: string
}

/** Dataset columns that produce one telemetry property value. */
export interface TelemetryProjectionPropertyMapping {
  /** Dataset column holding the telemetry value. */
  readonly valueField: string
  /** Dataset column holding the telemetry unit, when the property requires one. */
  readonly unitField?: string
}

/**
 * Lowered, serializable definition for projecting dataset rows into telemetry history.
 *
 * Each row shares one target object id and observation timestamp, then contributes up to one
 * telemetry point for every mapped property. A property-token projection is lowered to the same
 * shape with one entry, so execution and ownership have one canonical contract.
 */
export interface TelemetryProjectionDefinition {
  readonly _tag: "TelemetryProjectionDefinition"
  readonly id: string
  readonly objectTypeId: string
  readonly datasetId: string
  /** Dataset column holding the target object's primary id. */
  readonly objectIdField: string
  /** Dataset column holding the telemetry observation timestamp. */
  readonly atField: string
  /** Maps telemetry property id -> value and optional unit dataset columns. */
  readonly properties: Readonly<Record<string, TelemetryProjectionPropertyMapping>>
}

/** Union of all projection definition types. */
export type ProjectionDefinition =
  | ObjectProjectionDefinition
  | LinkProjectionDefinition
  | TelemetryProjectionDefinition

export interface ProjectionOwnership {
  readonly objects: readonly {
    readonly objectTypeId: string
    readonly existence: boolean
    readonly propertyIds: readonly string[]
  }[]
  readonly links: readonly {
    readonly sourceObjectTypeId: string
    readonly linkId: string
  }[]
  readonly telemetry: readonly {
    readonly objectTypeId: string
    readonly propertyId: string
  }[]
}

/** Canonical correlation between a projection kind and its materialization protocol. */
export type ProjectionProtocolIdentity =
  | { readonly projectionKind: "object"; readonly protocol: "replacement" }
  | { readonly projectionKind: "link"; readonly protocol: "replacement" }
  | { readonly projectionKind: "telemetry"; readonly protocol: "telemetry" }

export type ProjectionKind = ProjectionProtocolIdentity["projectionKind"]

export interface ObjectProjectionTarget {
  readonly objectTypeId: string
}

export interface LinkProjectionTarget {
  readonly sourceObjectTypeId: string
  readonly targetObjectTypeId: string
}

export interface ProjectionTargetByKind {
  readonly object: ObjectProjectionTarget
  readonly link: LinkProjectionTarget
  readonly telemetry: ObjectProjectionTarget
}

/** Object types affected by one projection, correlated with its projection kind. */
export type ProjectionTarget<TKind extends ProjectionKind = ProjectionKind> =
  ProjectionTargetByKind[TKind]

/**
 * Frozen semantic identity used to dispatch one registered projection.
 *
 * Dataset version metadata is attached only when a committed dataset event is routed. Keeping the
 * registry-owned fields together prevents the orchestrator from recomputing ontology semantics.
 */
export type ProjectionDispatchDescriptor = ProjectionDispatchDescriptorBase &
  ProjectionProtocolIdentity

interface ProjectionDispatchDescriptorBase {
  readonly projectionId: string
  readonly datasetId: string
  readonly ontologyRevision: string
  readonly projectionRevision: string
  readonly ownershipHash: string
}

export interface ResolvedProjection<TDefinition extends ProjectionDefinition> {
  readonly projectionId: string
  readonly datasetId: string
  /** The part of the ontology this projection reads; see `computeProjectionOntologyRevision`. */
  readonly ontologyRevision: string
  readonly projectionRevision: string
  readonly ownershipHash: string
  /** What decides the run's assertions; see `computeProjectionAssertionRevision`. */
  readonly assertionRevision: string
  readonly ownership: ProjectionOwnership
  readonly definition: TDefinition
}
