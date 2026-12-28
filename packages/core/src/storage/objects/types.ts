import type {
  ObjectQuery,
  ObjectQueryDirection,
  ObjectQueryPredicate,
  ObjectQuerySetOperation,
  ObjectQuerySortField,
  QueryScalarKind,
} from "../../objects/query"
import type { GroupRef } from "../../ontology/group-ref"
import type { UserRef } from "../../ontology/user-ref"
import type { Redactions } from "../../security/types"
import type { UserProfile } from "../../users"
import type { ArtifactHolder, UniqueValueRef } from "../ontology/materializations"
import type { ObjectReadExecutionLimits } from "./execution-limits"
import type { LinkBatchKey, ObjectBatchKey } from "./keys"

/**
 * Latest-state projection storage for objects and links.
 */

export interface ObjectRow {
  /** Cosine similarity, present only on named vector query results. */
  score?: number
  projectId: string
  objectTypeId: string
  primaryId: string
  properties: Record<string, unknown>
  createdAt: Date
  updatedAt: Date
  version: number
  /** Commit that produced the current effective row. */
  lastCommitId: string
  /**
   * Linked objects attached by an `expand` query node, keyed by link id.
   *
   * Populated by the core executor during graph-aware reads; storage providers
   * never read or write it. The wire response schema and the client `TwinObject`
   * `.links` typing are layered on top of this runtime shape.
   */
  links?: ObjectRowLinks
  /**
   * Properties omitted because the reader lacks a clearance, keyed by property id.
   *
   * Populated by the authorized object reader; storage providers never read or write it.
   */
  redactions?: Redactions
  /**
   * Profiles of the members an `expand` query node names, keyed by `ref.user()` property id.
   *
   * Populated by the authorized object reader from the member directory; storage providers never
   * read or write it.
   */
  users?: ObjectRowUsers
}

/** Per-link expansion result keyed by link id (see {@link ObjectQueryExpand}). */
export type ObjectRowLinks = Record<string, ExpandedLinkValue>

/**
 * Expanded profiles keyed by property id: one profile (or `null` when the property is empty or
 * names no member) for a `ref.user()` property, the members found in order for an array of them.
 * A property is absent when the reader may not view the member directory or cannot read its value.
 */
export type ObjectRowUsers = Record<string, UserProfile | readonly UserProfile[] | null>

/**
 * The value attached under one expanded link.
 *
 * Cardinality drives the shape: a `"one"` link yields a single object (or
 * `null` when the link is absent), a `"many"` link yields an array.
 */
export type ExpandedLinkValue = ExpandedObjectRow | readonly ExpandedObjectRow[] | null

/** A hydrated linked object, plus any properties carried on the link edge itself. */
export interface ExpandedObjectRow extends ObjectRow {
  /** Relationship metadata stored on the link instance, when present. */
  linkProperties?: Record<string, unknown>
}

export interface ObjectLinkRow {
  projectId: string
  sourceTypeId: string
  sourceId: string
  linkId: string
  targetTypeId: string
  targetId: string
  properties?: Record<string, unknown>
  createdAt: Date
  updatedAt: Date
  /** Commit that produced the current effective row. */
  lastCommitId: string
}

export type LinkDirection = "outgoing" | "incoming" | "both"

/** Stable physical-link order: source type/id, link id, then target type/id. */
export type ObjectLinkCursor = readonly [string, string, string, string, string]

export interface QueryObjectLinksInput {
  projectId: string
  /** Object identities are treated as a set; duplicate refs do not duplicate links. */
  objectRefs: readonly { objectTypeId: string; primaryId: string }[]
  direction: LinkDirection
  linkId?: string
  /** When present, both endpoints must belong to this set. An empty set matches no links. */
  endpointObjectTypeIds?: readonly string[]
  after?: ObjectLinkCursor
  limit: number
}

export interface QueryObjectLinksResult {
  links: readonly ObjectLinkRow[]
  hasMore: boolean
}

/**
 * A finite, provider-neutral selection rooted at exact object identities.
 *
 * Object and link instances are resolved live by the provider for every operation. The selection
 * describes only which paths and properties may become visible.
 */
export interface SelectedObjectReadScope {
  readonly kind: "selected"
  readonly roots: readonly ObjectReadRoot[]
}

export interface ObjectReadRoot {
  readonly anchor: {
    readonly objectTypeId: string
    readonly primaryId: string
  }
  readonly node: ObjectReadNode
}

export interface ObjectReadNode {
  /** Visible properties for every concrete object type selected at this path occurrence. */
  readonly objects: readonly ObjectReadObjectSelection[]
  readonly links: readonly ObjectReadLinkSelection[]
}

export interface ObjectReadObjectSelection {
  readonly objectTypeId: string
  readonly propertyIds: readonly string[]
}

export interface ObjectReadLinkSelection {
  /** Physical ontology link definitions allowed from this exact path occurrence. */
  readonly definitions: readonly ObjectReadLinkDefinitionSelection[]
  readonly target: ObjectReadNode
}

export interface ObjectReadLinkDefinitionSelection {
  readonly sourceObjectTypeId: string
  readonly linkId: string
  readonly targetObjectTypeIds: readonly string[]
  readonly propertyIds: readonly string[]
}

/** Detached and deeply immutable selection consumed by storage providers. */
export interface CompiledSelectedObjectReadScope {
  readonly kind: "selected"
  readonly roots: readonly CompiledObjectReadRoot[]
  readonly objects: readonly CompiledObjectReadObjectSelection[]
  readonly steps: readonly CompiledObjectReadStep[]
}

export interface CompiledObjectReadRoot {
  /** Id of this root's path occurrence. */
  readonly nodeId: number
  readonly objectTypeId: string
  readonly primaryId: string
}

export interface CompiledObjectReadObjectSelection extends ObjectReadObjectSelection {
  readonly nodeId: number
}

export interface CompiledObjectReadStep {
  /** Id of the target path occurrence reached by this step. */
  readonly nodeId: number
  readonly parentNodeId: number
  readonly sourceObjectTypeId: string
  readonly linkId: string
  readonly targetObjectTypeId: string
  readonly propertyIds: readonly string[]
}

/**
 * Objects narrowed by a condition on their concrete type.
 *
 * An object of a listed type is visible when its predicate matches it; objects of other types are
 * unaffected. A link is visible when both its endpoints are. Hidden objects and links behave
 * exactly like missing ones, and every read sees the live rows.
 */
export interface ConditionalObjectReadScope {
  readonly kind: "conditional"
  readonly conditions: readonly ObjectReadCondition[]
}

export interface ObjectReadCondition {
  /** A concrete type: a condition granted on a supertype is listed once per concrete type. */
  readonly objectTypeId: string
  /**
   * Validated by core as a filter over the type, with `scalarKind` resolved, and
   * `currentUser()` and `currentGroups()` bound to the reader. Providers compile it with their own predicate compiler.
   */
  readonly predicate: ObjectQueryPredicate
  /**
   * The same condition read from visibility keys, for a provider that indexes them. Absent when
   * none of the reader's conditions on the type has keys.
   */
  readonly visibility?: ObjectReadVisibility
}

/**
 * `predicate` read from keys: it matches an object exactly when one of `keys` shows it to everyone
 * to `user`, or to one of `groups`, or when `remainder` matches it.
 */
export interface ObjectReadVisibility {
  /** One per condition of the reader's roles that has keys, the same for every reader. */
  readonly keys: readonly ObjectVisibilityKeys[]
  /** The user reading; without one, an object is only shown by keys for everyone. */
  readonly user?: UserRef
  /** The groups of whoever is reading; absent for a reader in none. */
  readonly groups?: readonly GroupRef[]
  /** The reader's other conditions, bound to it: an object either matches is shown. */
  readonly remainder?: ObjectQueryPredicate
}

/**
 * Who a view condition shows an object to, read from the object alone: everyone holding the
 * condition, or the users and groups some of its properties name.
 *
 * `currentUser()` and `currentGroups()` only appear where a condition compares such references, so
 * a condition has keys unless it negates such a comparison, or needs two of them to hold at once. Unlike the
 * condition bound to a reader, keys are the same for every reader, so a provider can index them
 * once per condition. A reader sees an object when its keys show it to everyone, to the reader, or
 * to one of its groups.
 */
export type ObjectVisibilityKeys =
  /** Everyone, when `when` matches. `when` never reads who is reading. */
  | { readonly kind: "everyone"; readonly when: ObjectQueryPredicate }
  /** The user a `ref.user()` property holds, as `eq(property, currentUser())` compares it. */
  | { readonly kind: "user"; readonly propertyId: string }
  /** Each user a list holds, as `contains(property, currentUser())` compares them. */
  | { readonly kind: "users"; readonly propertyId: string }
  /** The group a `ref.group()` property holds, as `in(property, currentGroups())` compares it. */
  | { readonly kind: "group"; readonly propertyId: string }
  /** Each group a list holds, as `contains(property, currentGroups())` compares them. */
  | { readonly kind: "groups"; readonly propertyId: string }
  | { readonly kind: "union"; readonly items: readonly ObjectVisibilityKeys[] }
  /** `keys`, when `when` matches. `when` never reads who is reading. */
  | {
      readonly kind: "when"
      readonly when: ObjectQueryPredicate
      readonly keys: ObjectVisibilityKeys
    }

/**
 * Detached and deeply immutable conditions, one per concrete type, ordered by type id.
 *
 * Only `compileConditionalObjectReadScope` returns one, so a raw scope cannot reach a provider
 * unchecked. The brand exists in types alone. Its key is a string, not a `unique symbol`: a
 * symbol declared here is a different symbol in the emitted declarations, and packages that see
 * both would find their providers incompatible.
 */
export interface CompiledConditionalObjectReadScope {
  readonly "~compiledConditionalObjectReadScope": true
  readonly kind: "conditional"
  readonly conditions: readonly ObjectReadCondition[]
}

export type ObjectQueryCapabilityMap<T extends string> = Readonly<Partial<Record<T, boolean>>>

export type ObjectQueryScalarOperation = "equality" | "ordering"

export type ObjectQueryScalarOperations = Readonly<
  Partial<Record<QueryScalarKind, ObjectQueryCapabilityMap<ObjectQueryScalarOperation>>>
>

/**
 * Provider-declared object query support.
 *
 * Missing nested flags are treated as unsupported. The planner can use this
 * as a pushdown boundary and decide separately whether bounded fallback is
 * allowed for unsupported nodes.
 */
export interface ObjectQueryCapabilities {
  /** True only when `queryObjects` is implemented and should be called. */
  queryObjects: boolean
  /** True only when `countObjects` is implemented and should be called. */
  countObjects?: boolean
  /** True only when `existsObjects` is implemented and should be called. */
  existsObjects?: boolean
  /** True only when `facetObjects` is implemented and should be called. */
  facetObjects?: boolean
  nodes?: ObjectQueryCapabilityMap<ObjectQuery["kind"]>
  predicateOps?: ObjectQueryCapabilityMap<ObjectQueryPredicate["op"]>
  sortKinds?: ObjectQueryCapabilityMap<ObjectQuerySortField["kind"]>
  traversalDirections?: ObjectQueryCapabilityMap<ObjectQueryDirection>
  setOps?: ObjectQueryCapabilityMap<ObjectQuerySetOperation>
  /** Scalar operations whose semantics the provider can preserve exactly. */
  scalarOperations?: ObjectQueryScalarOperations
  features?: {
    /**
     * True only when the provider can expand `start.includeSubtypes` itself.
     * Storage-only providers usually cannot, because subtype expansion requires
     * the ontology registry and should fall back to the core executor.
     */
    includeSubtypes?: boolean
  }
  limits?: {
    maxLimit?: number
    maxPageSize?: number
    totalCount?: boolean
    stablePageTokens?: boolean
  }
  notes?: readonly string[]
}

export interface QueryObjectsInput {
  projectId: string
  query: ObjectQuery
  includeTotal?: boolean
}

export interface QueryObjectsResult {
  objects: readonly ObjectRow[]
  hasMore: boolean
  total?: number
  nextPageToken?: string
}

export interface CountObjectsInput {
  projectId: string
  query: ObjectQuery
}

export interface CountObjectsResult {
  count: number
}

export interface ExistsObjectsInput {
  projectId: string
  query: ObjectQuery
}

export interface ExistsObjectsResult {
  exists: boolean
}

export interface ObjectFacetRequest {
  propertyId: string
  limit: number
}

export interface ObjectFacetBucket {
  value: unknown
  count: number
}

export interface ObjectFacetResult {
  propertyId: string
  buckets: readonly ObjectFacetBucket[]
}

export interface FacetObjectsInput {
  projectId: string
  query: ObjectQuery
  facets: readonly ObjectFacetRequest[]
}

export interface FacetObjectsResult {
  /** Exact matching rows, including absent facet values and buckets beyond the limit. */
  total: number
  facets: readonly ObjectFacetResult[]
}

/** Provider-facing read-only surface for effective objects and links. */
export interface ObjectReadStorage {
  queryCapabilities(): ObjectQueryCapabilities

  queryObjects?(params: QueryObjectsInput): Promise<QueryObjectsResult>
  countObjects?(params: CountObjectsInput): Promise<CountObjectsResult>
  existsObjects?(params: ExistsObjectsInput): Promise<ExistsObjectsResult>
  facetObjects?(params: FacetObjectsInput): Promise<FacetObjectsResult>

  getByPrimaryId(params: {
    projectId: string
    objectTypeId: string
    primaryId: string
  }): Promise<ObjectRow | null>

  /**
   * The object holding a value of a unique property, by the key core computes for it, or null. A
   * selected reader answers null unless that object is in its scope and selects the property.
   */
  getByUniqueValue(params: { projectId: string } & UniqueValueRef): Promise<ObjectRow | null>

  /**
   * Check whether each requested property belongs to the reader's selection.
   *
   * Results align exactly with `items`, including duplicates. Selection is independent from the
   * property's current materialized value: an unrestricted reader selects every property of an
   * existing object even when that property has no stored value.
   */
  selectsObjectProperties(params: {
    projectId: string
    items: readonly {
      objectTypeId: string
      primaryId: string
      propertyId: string
    }[]
  }): Promise<readonly boolean[]>

  listLinks(params: {
    projectId: string
    objectTypeId: string
    objectId: string
    linkId?: string
    direction?: LinkDirection
  }): Promise<readonly ObjectLinkRow[]>

  /**
   * Batch fetch objects by (objectTypeId, primaryId) pairs.
   * Returns a Map keyed by {@link objectBatchKey}. Missing items are absent.
   */
  getByPrimaryIdBatch(params: {
    projectId: string
    items: readonly { objectTypeId: string; primaryId: string }[]
  }): Promise<ReadonlyMap<ObjectBatchKey, ObjectRow>>

  /**
   * Batch fetch links by (objectTypeId, objectId, linkId) tuples in the requested direction.
   * Direction defaults to outgoing.
   * Returns a Map keyed by {@link linkBatchKey}. Missing entries are absent.
   */
  listLinksBatch(params: {
    projectId: string
    direction?: LinkDirection
    items: readonly { objectTypeId: string; objectId: string; linkId: string }[]
  }): Promise<ReadonlyMap<LinkBatchKey, ObjectLinkRow[]>>

  /**
   * Read one canonical page of physical links incident to an object set.
   * Filtering, endpoint-type scope, cursoring, ordering, and the limit are provider-owned so a
   * bounded response never requires loading every incident link into the runtime.
   */
  queryLinks(params: QueryObjectLinksInput): Promise<QueryObjectLinksResult>

  list(params: {
    projectId: string
    objectTypeId?: string | readonly string[]
    primaryIdPrefix?: string
    primaryIdSuffix?: string
    updatedAfter?: Date
    updatedBefore?: Date
    createdAfter?: Date
    createdBefore?: Date
    limit?: number
    offset?: number
    orderBy?: "createdAt" | "updatedAt" | "primaryId"
    order?: "asc" | "desc"
  }): Promise<{ objects: readonly ObjectRow[]; hasMore: boolean; total: number }>
}

/** Provider capability for enforcing a precompiled object-read scope on every read. */
export interface ObjectReadScopeFactory {
  createSelectedReadScope(params: {
    projectId: string
    scope: CompiledSelectedObjectReadScope
    limits: ObjectReadExecutionLimits
  }): ObjectReadStorage

  /**
   * Read only the objects and links a conditional scope leaves visible. The provider applies the
   * conditions inside each statement, so filters, ordering, limits and totals run after them.
   */
  createConditionalReadScope(params: {
    projectId: string
    scope: CompiledConditionalObjectReadScope
  }): ObjectReadStorage
}

/** Latest-state projection storage, including selected reads and trusted internal primitives. */
export interface ObjectStorage extends ObjectReadStorage, ObjectReadScopeFactory {
  /**
   * Batch fetch every link incident to any of the given objects, in BOTH directions (the object as
   * link source or target). Returns a flat, de-duplicated list: a physical link incident to two
   * listed objects appears once. This unpaged primitive is reserved for trusted internal work and
   * deliberately absent from {@link ObjectReadStorage}; interactive reads use {@link queryLinks}.
   */
  listIncidentLinksBatch(params: {
    projectId: string
    items: readonly { objectTypeId: string; objectId: string }[]
  }): Promise<readonly ObjectLinkRow[]>

  /** Stable keyset page used by background reconciliation without a total-count scan. */
  listByPrimaryIdPage(params: {
    projectId: string
    objectTypeId: string
    afterPrimaryId?: string
    limit: number
  }): Promise<{ objects: readonly ObjectRow[]; nextPrimaryId?: string }>

  /**
   * The object properties whose value holds this artifact, nested anywhere in it: a keyset page in
   * `(objectTypeId, primaryId, propertyId)` order, by code point, after `after` when given. Every
   * object write keeps them current in its own transaction, and a deleted object holds nothing.
   *
   * Unscoped like {@link listIncidentLinksBatch}: whoever reaches an artifact through the objects
   * that hold it reads each of them through its own reader.
   */
  listArtifactHolders(params: {
    projectId: string
    artifactId: string
    after?: ArtifactHolder
    limit: number
  }): Promise<{ holders: readonly ArtifactHolder[]; next?: ArtifactHolder }>
}
