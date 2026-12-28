/**
 * Provider-neutral object query IR.
 *
 * The IR describes the requested object-set operation without committing to a
 * storage backend. Providers can push down the subset they support, while the
 * core planner decides whether a bounded fallback is acceptable.
 */

import type { ModelRef } from "../../models/catalog"
import type { ObjectRef } from "../../ontology/refs"

export type ObjectQueryDirection = "outgoing" | "incoming"
export type ObjectQuerySetOperation = "union" | "intersect" | "subtract"
export type ObjectQuerySortDirection = "asc" | "desc"
/** Scalar schema resolved by core validation for provider-neutral value semantics. */
export type QueryScalarKind =
  | "string"
  | "uuid"
  | "boolean"
  | "integer"
  | "double"
  | "decimal"
  | "date"
  | "timestamp"
  /** A `{ type: "user", id }` value, equal when both fields are. */
  | "userRef"
  /** A `{ type: "group", id }` value, equal when both fields are. */
  | "groupRef"
  /** A `{ type: "artifact", id }` value, equal when both fields are. */
  | "artifactRef"

export type ObjectQuery =
  | ObjectQueryStart
  | ObjectQueryRefs
  | ObjectQueryFilter
  | ObjectQueryText
  | ObjectQueryVector
  | ObjectQueryRerank
  | ObjectQueryTraverse
  | ObjectQuerySet
  | ObjectQuerySort
  | ObjectQueryLimit
  | ObjectQueryPage
  | ObjectQueryProject
  | ObjectQueryExpand

export interface ObjectQueryStart {
  kind: "start"
  objectTypeId: string
  includeSubtypes?: boolean
}

/**
 * Starts a query from an explicit, heterogeneous set of object identities.
 *
 * Unlike `start`, this source is intrinsically bounded. Providers can compile
 * it natively for composition with the rest of the IR; core resolves it through
 * `getByPrimaryIdBatch` when pushdown is unavailable. Normalization removes
 * duplicate identities and orders the set canonically by type and primary id.
 */
export interface ObjectQueryRefs {
  kind: "refs"
  refs: readonly ObjectRef[]
}

export interface ObjectQueryFilter {
  kind: "filter"
  input: ObjectQuery
  predicate: ObjectQueryPredicate
}

export interface ObjectQueryText {
  kind: "text"
  input: ObjectQuery
  query: string
  fields?: readonly string[]
  /**
   * Resolved search-profile defaults, keyed by object type id.
   *
   * Providers receive this from core validation when `fields` is omitted so
   * multi-type text queries do not leak one type's defaults onto another.
   */
  fieldsByObjectType?: Readonly<Record<string, readonly string[]>>
}

export interface ObjectQueryVector {
  kind: "vector"
  input: ObjectQuery
  /** Text is embedded by the server using the named profile's model before storage execution. */
  vector: readonly number[] | string
  profile: string
  /** Populated by canonical validation, never trusted from the wire. */
  configuration?: string
  source?: readonly string[]
  k: number
}

export interface ObjectQueryTraverse {
  kind: "traverse"
  input: ObjectQuery
  linkId: string
  direction: ObjectQueryDirection
  /**
   * Constrains incoming traversal to one source object type. Without it,
   * incoming traversal matches every object type that declares a link with
   * this `linkId` targeting the input set. The fluent builder always sets it
   * from the link token's owner type.
   */
  sourceObjectTypeId?: string
  /**
   * Every object type the traversal can reach, subtypes included.
   *
   * Core-resolved, never authored: query validation fills this from the ontology before provider
   * pushdown. A provider looks only at these types, so a link's meaning is the ontology's, and it
   * skips every other type's rows and indexes. An edge to a type the link no longer allows stays
   * stored, and comes back if the link allows that type again. Absent when the ontology cannot
   * name the types, as with a wildcard link.
   */
  endpointObjectTypeIds?: readonly string[]
}

/** Explicit server-side reordering of a bounded vector candidate set. */
export interface ObjectQueryRerank {
  kind: "rerank"
  input: ObjectQuery
  model: ModelRef
}

export interface ObjectQuerySet {
  kind: "set"
  op: ObjectQuerySetOperation
  inputs: readonly ObjectQuery[]
}

export interface ObjectQuerySort {
  kind: "sort"
  input: ObjectQuery
  fields: readonly ObjectQuerySortField[]
}

export interface ObjectQueryLimit {
  kind: "limit"
  input: ObjectQuery
  limit: number
}

export interface ObjectQueryPage {
  kind: "page"
  input: ObjectQuery
  pageSize: number
  pageToken?: string
}

export interface ObjectQueryProject {
  kind: "project"
  input: ObjectQuery
  properties?: readonly string[]
}

/**
 * Attaches linked objects to the result set without changing which objects
 * match — the graph-read counterpart to `traverse` (which replaces the set).
 *
 * Like `project`, `expand` is output-shaping: it is normalized to the
 * outermost layer, and `count`/`exists` ignore it. Each {@link ObjectExpansion}
 * names a link to hydrate; nesting walks further hops.
 */
export interface ObjectQueryExpand {
  kind: "expand"
  input: ObjectQuery
  expansions: readonly ObjectExpansion[]
  /**
   * `ref.user()` properties whose members' profiles attach under each row's `users`, keyed by
   * property id. Profiles come from the member directory, not object storage: the core executor
   * removes this field before planning, so storage providers never receive it.
   */
  users?: readonly string[]
}

export interface ObjectExpansion {
  linkId: string
  /** Defaults to "outgoing". Incoming reuses `sourceObjectTypeId` to disambiguate, like traverse. */
  direction: ObjectQueryDirection
  /** Constrains an incoming expansion to one source object type (see traverse). */
  sourceObjectTypeId?: string
  /**
   * Every object type this expansion can hydrate, subtypes included.
   *
   * Core-resolved, never authored (see {@link ObjectQueryTraverse.endpointObjectTypeIds}).
   */
  endpointObjectTypeIds?: readonly string[]
  /** Bounds a "many" expansion to the top-N links per parent. */
  limit?: number
  /** Deterministic ordering for a bounded "many" expansion, against the target type. */
  orderBy?: readonly ObjectQuerySortField[]
  /** Nested expansions, hydrated from the target objects of this expansion. */
  expand?: readonly ObjectExpansion[]
  /** `ref.user()` properties of the target objects whose profiles attach under their `users`. */
  users?: readonly string[]
  /**
   * Resolved link cardinality, driving the attached value shape: `"one"` yields a
   * single object (or `null`), `"many"` yields an array.
   *
   * Core-resolved, never authored: the core executor fills this from the ontology
   * before provider pushdown (like {@link ObjectQueryText.fieldsByObjectType}), so
   * a storage provider can shape the result without an ontology. The bounded
   * fallback re-derives cardinality per parent row and ignores this field. The
   * planner only pushes an expansion down once it is set.
   */
  cardinality?: "one" | "many"
}

export type ObjectQueryPredicate =
  | ObjectQueryPredicateGroup
  | ObjectQueryPredicateNot
  | ObjectQueryPredicateComparison
  | ObjectQueryPredicateIn
  | ObjectQueryPredicateExists
  | ObjectQueryPredicateContains
  | ObjectQueryPredicateConstant

export interface ObjectQueryPredicateGroup {
  op: "and" | "or"
  items: readonly ObjectQueryPredicate[]
}

export interface ObjectQueryPredicateNot {
  op: "not"
  item: ObjectQueryPredicate
}

export interface ObjectQueryPredicateComparison {
  op: "eq" | "neq" | "lt" | "lte" | "gt" | "gte"
  propertyId: string
  value: unknown
  /** Core-resolved scalar schema used by providers; never authored by callers. */
  scalarKind?: QueryScalarKind
}

export interface ObjectQueryPredicateIn {
  op: "in"
  propertyId: string
  values: readonly unknown[]
  /** Core-resolved scalar schema used by providers; never authored by callers. */
  scalarKind?: QueryScalarKind
}

export interface ObjectQueryPredicateExists {
  op: "exists"
  propertyId: string
  value: boolean
}

export interface ObjectQueryPredicateContains {
  op: "contains"
  propertyId: string
  value: unknown
  /**
   * Core-resolved scalar schema of the array's items when the property is an array; never
   * authored by callers. String substring and map key matches carry none.
   */
  scalarKind?: QueryScalarKind
}

/**
 * Matches every row or none, reading no property.
 *
 * Core-produced, never authored: binding a query can settle a predicate before storage runs it,
 * and a literal lets the database planner skip the scan. The HTTP schema does not accept it.
 */
export interface ObjectQueryPredicateConstant {
  op: "constant"
  value: boolean
}

export type ObjectQuerySortField =
  | {
      kind: "property"
      propertyId: string
      direction?: ObjectQuerySortDirection
      /** Core-resolved scalar schema used by providers; never authored by callers. */
      scalarKind?: QueryScalarKind
    }
  | { kind: "relevance"; direction?: ObjectQuerySortDirection }

export interface ObjectQueryResultShape {
  objectTypeIds: readonly string[]
}
