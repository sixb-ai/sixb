import type {
  ObjectRef,
  ObjectType,
  OntologyRegistry,
  Property,
  Schema,
  ValueType,
} from "../../ontology"
import { normalizeDecimalValue } from "../../ontology"
import { formatUnknownObjectTypeMessage } from "../../ontology/errors"
import { isCurrentGroups } from "../../ontology/group-ref"
import { linkTargetObjectTypeIds } from "../../ontology/link-targets"
import {
  isContainsSchema,
  isExactSchema,
  isSortableSchema,
  isTextSchema,
  queryScalarKindForSchema,
  resolvePropertyQueryCapabilities,
} from "../../ontology/query-capabilities"
import { isCurrentUser, isUserRefPropertySchema } from "../../ontology/user-ref"
import {
  normalizeSchemaValue,
  validatePropertyValue,
  validateSchemaValue,
} from "../../ontology/validation"
import { MAX_VECTOR_K, normalizeVector, vectorConfiguration } from "../vectors/profile"
import { hasVectorProfile, isVectorProfileQuery } from "../vectors/query"
import { ObjectQueryValidationError } from "./errors"
import type {
  ObjectExpansion,
  ObjectQuery,
  ObjectQueryDirection,
  ObjectQueryPredicate,
  ObjectQueryResultShape,
  ObjectQuerySetOperation,
  ObjectQuerySortField,
  ObjectQueryTraverse,
  ObjectQueryVector,
  QueryScalarKind,
} from "./ir"
import { normalizeObjectQuery } from "./normalize"
import { MAX_RERANK_CANDIDATES } from "./reranking-limits"

export interface ObjectQueryValidationIssue {
  path: string
  code: string
  message: string
}

export interface ValidatedObjectQuery {
  query: ObjectQuery
  result: ObjectQueryResultShape
  /**
   * Every object type the query touches, including intermediate traversal types and the subtypes
   * an outgoing link can reach.
   */
  touchedObjectTypeIds: readonly string[]
}

export interface ObjectQueryValidationOptions {
  ontology: OntologyRegistry
  maxLimit?: number
  maxPageSize?: number
  maxRefs?: number
  normalize?: boolean
  /** Name the types each traversal and expansion can reach, for a provider. See `ObjectQueryTraverse`. */
  resolveLinkEndpoints?: boolean
  /**
   * What the caller discovers of the ontology. An issue that says what a type accepts instead, an
   * unknown property or one that cannot be filtered, lists only the properties it shows on the
   * type, so the query is fixed on the next try. Without it the issue lists none: validation reads
   * the complete registry, which holds types the caller may not view.
   */
  discovery?: ObjectQueryDiscovery
}

/**
 * The ontology a caller discovers, as an issue that lists a type's properties reads it: a reader's
 * authorized view, or the registry itself for a caller that sees all of it.
 */
export interface ObjectQueryDiscovery {
  getObjectTypeById(objectTypeId: string): { readonly properties: readonly { id: string }[] } | null
}

/** Opaque semantic state carried by the canonical query validator for an internal admission. */
export type ObjectQueryAdmissionState = object

export type ObjectQueryPropertyUse =
  | "filter"
  | "text"
  | "vector"
  | "sort"
  | "project"
  | "expand.orderBy"
  | "facet"

export type ObjectQueryEdgeUse = "traverse" | "expand" | "queryLinks"

export interface ObjectQueryAdmissionTransition {
  readonly state: ObjectQueryAdmissionState
  /** Recorded during the walk and raised only after ordinary validation succeeds. */
  readonly denial?: Error
}

/**
 * Internal semantic admission reducer driven by the canonical query validator.
 *
 * It deliberately has no AST visitor: validation owns recursion through query nodes, predicates,
 * and expansions, while an admission only reduces the semantic sources, properties, edges, and
 * set operations it observes.
 */
export interface ObjectQuerySemanticAdmission {
  empty(): ObjectQueryAdmissionState
  source(input: {
    readonly kind: "start" | "refs"
    readonly result: ObjectQueryResultShape
    readonly objectTypeId?: string
    readonly refs?: readonly ObjectRef[]
    readonly path: string
  }): ObjectQueryAdmissionTransition
  property(input: {
    readonly state: ObjectQueryAdmissionState
    readonly propertyId: string
    readonly objectTypeId?: string
    readonly use: ObjectQueryPropertyUse
    readonly path: string
  }): Error | undefined
  edge(input: {
    readonly state: ObjectQueryAdmissionState
    /** Ontology-resolved shape after following this edge. */
    readonly result: ObjectQueryResultShape
    readonly linkId: string
    readonly direction: ObjectQueryDirection
    readonly sourceObjectTypeId?: string
    readonly use: ObjectQueryEdgeUse
    readonly path: string
  }): ObjectQueryAdmissionTransition
  set(input: {
    readonly op: ObjectQuerySetOperation
    readonly states: readonly ObjectQueryAdmissionState[]
    readonly path: string
  }): ObjectQueryAdmissionState
}

export interface AdmittedObjectQuery extends ValidatedObjectQuery {
  /** Root provenance for terminal-specific checks such as facets and physical link queries. */
  admissionState: ObjectQueryAdmissionState
}

type QueryValidationContext = Required<
  Pick<
    ObjectQueryValidationOptions,
    "maxLimit" | "maxPageSize" | "maxRefs" | "resolveLinkEndpoints"
  >
> & {
  ontology: OntologyRegistry
  discovery: ObjectQueryDiscovery | undefined
  valueTypesById: ReadonlyMap<string, ValueType>
  issues: ObjectQueryValidationIssue[]
  touchedObjectTypeIds: Set<string>
  admission: ObjectQuerySemanticAdmission
  admissionDenials: Error[]
}

interface QueryNodeValidation {
  result: ObjectQueryResultShape
  query: ObjectQuery
}

interface QueryValidationResult extends QueryNodeValidation {
  admissionState: ObjectQueryAdmissionState
}

interface TextFieldResolution {
  fieldsByObjectType?: Record<string, string[]>
}

const DEFAULT_MAX_LIMIT = 1_000
const DEFAULT_MAX_PAGE_SIZE = 1_000
const DEFAULT_MAX_REFS = 1_000

const NOOP_ADMISSION_STATE = Object.freeze({})
const NOOP_QUERY_ADMISSION: ObjectQuerySemanticAdmission = Object.freeze({
  empty: () => NOOP_ADMISSION_STATE,
  source: () => ({ state: NOOP_ADMISSION_STATE }),
  property: () => undefined,
  edge: (input: Parameters<ObjectQuerySemanticAdmission["edge"]>[0]) => ({
    state: input.state,
  }),
  set: (input: Parameters<ObjectQuerySemanticAdmission["set"]>[0]) =>
    input.states[0] ?? NOOP_ADMISSION_STATE,
})

/**
 * Admit a query only when both admissions admit it, each reducing its own state.
 *
 * The first denial wins, in order, so composing keeps each admission's messages unchanged.
 */
export function composeObjectQueryAdmissions(
  first: ObjectQuerySemanticAdmission,
  second: ObjectQuerySemanticAdmission
): ObjectQuerySemanticAdmission {
  const parts = new WeakMap<
    ObjectQueryAdmissionState,
    readonly [ObjectQueryAdmissionState, ObjectQueryAdmissionState]
  >()
  const join = (
    left: ObjectQueryAdmissionState,
    right: ObjectQueryAdmissionState
  ): ObjectQueryAdmissionState => {
    const state = Object.freeze({})
    parts.set(state, [left, right])
    return state
  }
  const split = (state: ObjectQueryAdmissionState) => {
    const pair = parts.get(state)
    if (!pair) throw new Error("[Sixb] Composed query admission received a foreign state.")
    return pair
  }
  const transition = (
    left: ObjectQueryAdmissionTransition,
    right: ObjectQueryAdmissionTransition
  ): ObjectQueryAdmissionTransition => {
    const denial = left.denial ?? right.denial
    return { state: join(left.state, right.state), ...(denial ? { denial } : {}) }
  }

  const admission: ObjectQuerySemanticAdmission = {
    empty: () => join(first.empty(), second.empty()),
    source: (input) => transition(first.source(input), second.source(input)),
    edge: (input) => {
      const [left, right] = split(input.state)
      return transition(
        first.edge({ ...input, state: left }),
        second.edge({ ...input, state: right })
      )
    },
    property: (input) => {
      const [left, right] = split(input.state)
      return (
        first.property({ ...input, state: left }) ?? second.property({ ...input, state: right })
      )
    },
    set: (input) => {
      const pairs = input.states.map(split)
      return join(
        first.set({ ...input, states: pairs.map(([left]) => left) }),
        second.set({ ...input, states: pairs.map(([, right]) => right) })
      )
    },
  }
  return Object.freeze(admission)
}

export function validateObjectQuery(
  query: ObjectQuery,
  options: ObjectQueryValidationOptions
): ValidatedObjectQuery {
  const admitted = validateObjectQueryWithAdmission(query, options, NOOP_QUERY_ADMISSION)
  return {
    query: admitted.query,
    result: admitted.result,
    touchedObjectTypeIds: admitted.touchedObjectTypeIds,
  }
}

/**
 * Validate and semantically admit one query in the same canonical walk.
 *
 * This is an internal direct-file API. It is intentionally absent from public query barrels.
 */
export function validateObjectQueryWithAdmission(
  query: ObjectQuery,
  options: ObjectQueryValidationOptions,
  admission: ObjectQuerySemanticAdmission
): AdmittedObjectQuery {
  const normalized = options.normalize === false ? query : normalizeObjectQuery(query)
  const ctx = createValidationContext(options, admission)
  validateVectorComposition(query, ctx)
  const validation = validateQueryNode(normalized, "$", ctx)

  if (ctx.issues.length > 0) {
    throw new ObjectQueryValidationError(ctx.issues)
  }
  const denial = ctx.admissionDenials[0]
  if (denial) throw denial

  return {
    query: validation.query,
    result: validation.result,
    touchedObjectTypeIds: [...ctx.touchedObjectTypeIds],
    admissionState: validation.admissionState,
  }
}

export function collectObjectQueryValidationIssues(
  query: ObjectQuery,
  options: ObjectQueryValidationOptions
): readonly ObjectQueryValidationIssue[] {
  const normalized = options.normalize === false ? query : normalizeObjectQuery(query)
  const ctx = createValidationContext(options, NOOP_QUERY_ADMISSION)
  validateVectorComposition(query, ctx)
  validateQueryNode(normalized, "$", ctx)
  return ctx.issues
}

export function resolveObjectQueryResultShape(
  query: ObjectQuery,
  options: ObjectQueryValidationOptions
): ObjectQueryResultShape {
  return validateObjectQuery(query, options).result
}

function validateVectorComposition(query: ObjectQuery, ctx: QueryValidationContext): void {
  if (hasVectorProfile(query) && !isVectorProfileQuery(query))
    ctx.issues.push({
      path: "$",
      code: "vector.composition",
      message:
        "Vector profiles support one top-k over one concrete type, with filters, traversals or sets before ranking, optional reranking, then limit/project.",
    })
}

function createValidationContext(
  options: ObjectQueryValidationOptions,
  admission: ObjectQuerySemanticAdmission
): QueryValidationContext {
  return {
    ontology: options.ontology,
    discovery: options.discovery,
    valueTypesById: options.ontology.getValueTypesById(),
    maxLimit: options.maxLimit ?? DEFAULT_MAX_LIMIT,
    maxPageSize: options.maxPageSize ?? DEFAULT_MAX_PAGE_SIZE,
    maxRefs: options.maxRefs ?? DEFAULT_MAX_REFS,
    resolveLinkEndpoints: options.resolveLinkEndpoints ?? false,
    issues: [],
    touchedObjectTypeIds: new Set<string>(),
    admission,
    admissionDenials: [],
  }
}

function validateQueryNode(
  query: ObjectQuery,
  path: string,
  ctx: QueryValidationContext
): QueryValidationResult {
  const validation = dispatchQueryNode(query, path, ctx)

  // Record every intermediate result shape so callers can authorize all
  // object types a query touches, not just the types it returns.
  for (const objectTypeId of validation.result.objectTypeIds) {
    ctx.touchedObjectTypeIds.add(objectTypeId)
  }

  return validation
}

function dispatchQueryNode(
  query: ObjectQuery,
  path: string,
  ctx: QueryValidationContext
): QueryValidationResult {
  switch (query.kind) {
    case "start": {
      const validation = validateStart(query.objectTypeId, query.includeSubtypes, path, ctx)
      return {
        ...validation,
        admissionState: admitTransition(
          ctx,
          ctx.admission.source({
            kind: "start",
            result: validation.result,
            objectTypeId: query.objectTypeId,
            path,
          })
        ),
      }
    }
    case "refs": {
      const validation = validateRefs(query.refs, path, ctx)
      return {
        ...validation,
        admissionState: admitTransition(
          ctx,
          ctx.admission.source({
            kind: "refs",
            result: validation.result,
            refs: validation.query.kind === "refs" ? validation.query.refs : query.refs,
            path,
          })
        ),
      }
    }
    case "filter": {
      const input = validateQueryNode(query.input, `${path}.input`, ctx)
      const predicate = validatePredicate(
        query.predicate,
        input.result,
        input.admissionState,
        `${path}.predicate`,
        ctx
      )
      return {
        result: input.result,
        query: { ...query, input: input.query, predicate },
        admissionState: input.admissionState,
      }
    }
    case "text": {
      const input = validateQueryNode(query.input, `${path}.input`, ctx)
      const textFields = validateTextQuery(
        query.query,
        query.fields,
        input.result,
        input.admissionState,
        path,
        ctx
      )
      return {
        result: input.result,
        query: {
          ...query,
          input: input.query,
          fields: query.fields,
          fieldsByObjectType: query.fields ? undefined : textFields.fieldsByObjectType,
        },
        admissionState: input.admissionState,
      }
    }
    case "vector": {
      const input = validateQueryNode(query.input, `${path}.input`, ctx)
      return {
        result: input.result,
        query: validateVectorProfileQuery(
          { ...query, input: input.query },
          input.result,
          input.admissionState,
          path,
          ctx
        ),
        admissionState: input.admissionState,
      }
    }
    case "traverse": {
      const input = validateQueryNode(query.input, `${path}.input`, ctx)
      const result = validateTraverse(
        query.linkId,
        query.direction,
        query.sourceObjectTypeId,
        input.result,
        path,
        ctx
      )
      return {
        result,
        query: { ...withLinkEndpoints(query, input.result, ctx), input: input.query },
        admissionState: admitTransition(
          ctx,
          ctx.admission.edge({
            state: input.admissionState,
            result,
            linkId: query.linkId,
            direction: query.direction,
            sourceObjectTypeId: query.sourceObjectTypeId,
            use: "traverse",
            path,
          })
        ),
      }
    }
    case "rerank": {
      const input = validateQueryNode(query.input, `${path}.input`, ctx)
      if (
        input.query.kind !== "vector" ||
        typeof input.query.vector !== "string" ||
        input.query.k > MAX_RERANK_CANDIDATES
      ) {
        addIssue(
          ctx,
          path,
          "invalid_rerank_input",
          `Reranking requires a text vector query with k at most ${MAX_RERANK_CANDIDATES}, before limit or project.`
        )
      }
      if (
        typeof query.model?.provider !== "string" ||
        !query.model.provider.trim() ||
        query.model.provider.trim() !== query.model.provider ||
        typeof query.model.modelId !== "string" ||
        !query.model.modelId.trim() ||
        query.model.modelId.trim() !== query.model.modelId
      ) {
        addIssue(
          ctx,
          path,
          "invalid_rerank_model",
          "Reranking requires an explicit provider and model ID."
        )
      }
      return { ...input, query: { ...query, model: { ...query.model }, input: input.query } }
    }
    case "set":
      return validateSet(query.inputs, query.op, path, ctx)
    case "sort": {
      const input = validateQueryNode(query.input, `${path}.input`, ctx)
      const fields = validateSortFields(
        query.fields,
        input.result,
        input.admissionState,
        "sort",
        path,
        ctx
      )
      return {
        result: input.result,
        query: { ...query, input: input.query, fields },
        admissionState: input.admissionState,
      }
    }
    case "limit": {
      const input = validateQueryNode(query.input, `${path}.input`, ctx)
      validateLimit(query.limit, path, ctx)
      return {
        result: input.result,
        query: { ...query, input: input.query },
        admissionState: input.admissionState,
      }
    }
    case "page": {
      const input = validateQueryNode(query.input, `${path}.input`, ctx)
      validatePage(query.pageSize, query.pageToken, path, ctx)
      return {
        result: input.result,
        query: { ...query, input: input.query },
        admissionState: input.admissionState,
      }
    }
    case "project": {
      const input = validateQueryNode(query.input, `${path}.input`, ctx)
      validateProjection(query.properties, input.result, input.admissionState, path, ctx)
      return {
        result: input.result,
        query: { ...query, input: input.query },
        admissionState: input.admissionState,
      }
    }
    case "expand": {
      const input = validateQueryNode(query.input, `${path}.input`, ctx)

      // Profiles are read for the rows a query returns. On a set operand they would have no row to
      // attach to, so only the outermost expand, where normalization puts it, may name them.
      const usersAllowed = path === "$"

      // expand is output-shaping: it attaches links without changing the matched
      // set, so the result type is the input's result type.
      const expansions = validateExpansions(
        query.expansions,
        input.result,
        input.admissionState,
        `${path}.expansions`,
        ctx,
        usersAllowed
      )
      validateUserExpansions(query.users, input.result, `${path}.users`, ctx, usersAllowed)
      validateUserExpansionsProjected(query.users, input.query, `${path}.users`, ctx)

      return {
        result: input.result,
        query: { ...query, input: input.query, expansions },
        admissionState: input.admissionState,
      }
    }
  }
}

function validateRefs(
  refs: readonly ObjectRef[],
  path: string,
  ctx: QueryValidationContext
): QueryNodeValidation {
  if (refs.length === 0) {
    addIssue(ctx, `${path}.refs`, "empty_refs", "refs must include at least one object reference")
  }
  if (refs.length > ctx.maxRefs) {
    addIssue(
      ctx,
      `${path}.refs`,
      "too_many_refs",
      `refs must include at most ${ctx.maxRefs} object references`
    )
  }

  const objectTypeIds = new Set<string>()
  refs.forEach((ref, index) => {
    const refPath = `${path}.refs[${index}]`
    if (!ref.objectTypeId) {
      addIssue(ctx, `${refPath}.objectTypeId`, "missing_object_type", "objectTypeId is required")
    } else if (!ctx.ontology.getObjectTypeById(ref.objectTypeId)) {
      addIssue(
        ctx,
        `${refPath}.objectTypeId`,
        "unknown_object_type",
        formatUnknownObjectTypeMessage(ref.objectTypeId)
      )
    } else {
      objectTypeIds.add(ref.objectTypeId)
    }

    if (!ref.primaryId) {
      addIssue(ctx, `${refPath}.primaryId`, "missing_primary_id", "primaryId is required")
    }
  })

  return {
    result: { objectTypeIds: [...objectTypeIds] },
    query: { kind: "refs", refs: refs.map((ref) => ({ ...ref })) },
  }
}

function validateStart(
  objectTypeId: string,
  includeSubtypes: boolean | undefined,
  path: string,
  ctx: QueryValidationContext
): QueryNodeValidation {
  if (!objectTypeId) {
    addIssue(ctx, path, "missing_object_type", "start.objectTypeId is required")
    return { result: { objectTypeIds: [] }, query: { kind: "start", objectTypeId } }
  }

  if (!ctx.ontology.getObjectTypeById(objectTypeId)) {
    addIssue(ctx, path, "unknown_object_type", formatUnknownObjectTypeMessage(objectTypeId))
    return { result: { objectTypeIds: [] }, query: { kind: "start", objectTypeId } }
  }

  const objectTypeIds = includeSubtypes ? withSubtypes([objectTypeId], ctx) : [objectTypeId]

  return { result: { objectTypeIds }, query: { kind: "start", objectTypeId, includeSubtypes } }
}

function validatePredicate(
  predicate: ObjectQueryPredicate,
  shape: ObjectQueryResultShape,
  admissionState: ObjectQueryAdmissionState,
  path: string,
  ctx: QueryValidationContext
): ObjectQueryPredicate {
  switch (predicate.op) {
    case "and":
    case "or":
      if (predicate.items.length === 0) {
        addIssue(
          ctx,
          path,
          "empty_predicate_group",
          `Predicate '${predicate.op}' must not be empty`
        )
      }
      return {
        ...predicate,
        items: predicate.items.map((item, index) =>
          validatePredicate(item, shape, admissionState, `${path}.items[${index}]`, ctx)
        ),
      }
    case "not":
      return {
        ...predicate,
        item: validatePredicate(predicate.item, shape, admissionState, `${path}.item`, ctx),
      }
    case "eq":
    case "neq":
    case "lt":
    case "lte":
    case "gt":
    case "gte": {
      const { scalarKind: _authoredScalarKind, ...authoredPredicate } = predicate
      const scalarKind = resolveAndValidatePredicateProperty(
        predicate.propertyId,
        predicate.op,
        shape,
        path,
        ctx
      )
      validatePredicateValue(predicate.propertyId, predicate.op, predicate.value, shape, path, ctx)
      admitProperty(ctx, {
        state: admissionState,
        propertyId: predicate.propertyId,
        use: "filter",
        path,
      })
      return {
        ...authoredPredicate,
        value: normalizeObjectQueryValue(predicate.value, scalarKind),
        ...(scalarKind ? { scalarKind } : {}),
      }
    }
    case "in": {
      const { scalarKind: _authoredScalarKind, ...authoredPredicate } = predicate
      const scalarKind = resolveAndValidatePredicateProperty(
        predicate.propertyId,
        predicate.op,
        shape,
        path,
        ctx
      )
      if (predicate.values.length === 0) {
        addIssue(ctx, path, "empty_in_values", "Predicate 'in' must include at least one value")
      }
      predicate.values.forEach((value, index) => {
        validatePredicateValue(
          predicate.propertyId,
          predicate.op,
          value,
          shape,
          `${path}.values[${index}]`,
          ctx
        )
      })
      admitProperty(ctx, {
        state: admissionState,
        propertyId: predicate.propertyId,
        use: "filter",
        path,
      })
      return {
        ...authoredPredicate,
        values: predicate.values.map((value) => normalizeObjectQueryValue(value, scalarKind)),
        ...(scalarKind ? { scalarKind } : {}),
      }
    }
    case "exists":
      resolveAndValidatePredicateProperty(predicate.propertyId, predicate.op, shape, path, ctx)
      admitProperty(ctx, {
        state: admissionState,
        propertyId: predicate.propertyId,
        use: "filter",
        path,
      })
      if (typeof predicate.value !== "boolean") {
        addIssue(ctx, path, "invalid_exists_value", "Predicate 'exists' value must be boolean")
      }
      return predicate
    case "constant":
      if (typeof predicate.value !== "boolean") {
        addIssue(ctx, path, "invalid_constant_value", "Predicate 'constant' value must be boolean")
      }
      return predicate
    case "contains": {
      const { scalarKind: _authoredScalarKind, ...authoredPredicate } = predicate
      const scalarKind = resolveAndValidatePredicateProperty(
        predicate.propertyId,
        predicate.op,
        shape,
        path,
        ctx
      )
      validateContainsValue(predicate.propertyId, predicate.value, shape, path, ctx)
      admitProperty(ctx, {
        state: admissionState,
        propertyId: predicate.propertyId,
        use: "filter",
        path,
      })
      return {
        ...authoredPredicate,
        value: normalizeObjectQueryValue(predicate.value, scalarKind),
        ...(scalarKind ? { scalarKind } : {}),
      }
    }
  }
}

function resolveAndValidatePredicateProperty(
  propertyId: string,
  op: ObjectQueryPredicate["op"],
  shape: ObjectQueryResultShape,
  path: string,
  ctx: QueryValidationContext
): QueryScalarKind | undefined {
  const properties = getPropertiesForResult(propertyId, shape, path, ctx)
  if (properties.length === 0) return undefined
  const schemas: Schema[] = []

  for (const { objectType, property } of properties) {
    const schema = resolveSchemaForProperty(property, objectType.id, ctx, path)
    if (schema) schemas.push(schema)

    if (isPrimaryExactPredicate(property, op)) {
      continue
    }

    if (property.query?.searchable !== true || property.query.filterable !== true) {
      addIssue(
        ctx,
        path,
        "property_not_filterable",
        notFilterableMessage(objectType, property, ctx)
      )
      continue
    }

    if (!schema) continue

    if ((op === "lt" || op === "lte" || op === "gt" || op === "gte") && !isSortableSchema(schema)) {
      addIssue(
        ctx,
        path,
        "operator_not_supported_for_schema",
        `Predicate '${op}' cannot be used with property '${propertyId}' on '${objectType.id}' because its schema is not orderable`
      )
    }

    if ((op === "eq" || op === "neq" || op === "in" || op === "exists") && !isExactSchema(schema)) {
      addIssue(
        ctx,
        path,
        "operator_not_supported_for_schema",
        `Predicate '${op}' cannot be used with property '${propertyId}' on '${objectType.id}' because its schema cannot be exact-matched`
      )
    }

    if (op === "contains" && !isContainsSchema(schema)) {
      addIssue(
        ctx,
        path,
        "operator_not_supported_for_schema",
        `Predicate 'contains' cannot be used with property '${propertyId}' on '${objectType.id}' because its schema is not string, array, or map`
      )
    }
  }

  if (op === "exists") return undefined
  if (op === "contains") return resolveArrayItemScalarKind(schemas, ctx)
  return resolveCommonQueryScalarKind(schemas, propertyId, path, ctx)
}

/**
 * Item scalar kind for `contains` over arrays, so array membership compares items the way `eq`
 * compares values. Strings and maps keep substring and key semantics, and mixed item kinds keep the
 * untyped comparison.
 */
function resolveArrayItemScalarKind(
  schemas: readonly Schema[],
  ctx: QueryValidationContext
): QueryScalarKind | undefined {
  const kinds = new Set<QueryScalarKind | undefined>()
  for (const schema of schemas) {
    if (typeof schema === "string" || schema.type !== "array") return undefined
    const items = resolveValueTypeRefs(schema.items, ctx.valueTypesById)
    kinds.add(items ? queryScalarKindForSchema(items) : undefined)
  }
  return kinds.size === 1 ? [...kinds][0] : undefined
}

function resolveValueTypeRefs(
  schema: Schema,
  valueTypesById: ReadonlyMap<string, ValueType>,
  seen = new Set<string>()
): Schema | undefined {
  if (typeof schema === "string" || schema.type !== "valueTypeRef") return schema
  if (seen.has(schema.valueTypeId)) return undefined
  seen.add(schema.valueTypeId)
  const resolved = schema._resolved ?? valueTypesById.get(schema.valueTypeId)?.schema
  return resolved ? resolveValueTypeRefs(resolved, valueTypesById, seen) : undefined
}

/**
 * Write a compared value in the form storage writes it. Stores compare dates and timestamps as
 * their canonical text, so `…T02:00:00+02:00` and `…T00:00:00Z` only meet once both are canonical.
 * A value that does not normalize stays as authored: validation reports it.
 */
function normalizeObjectQueryValue(value: unknown, scalarKind: QueryScalarKind | undefined) {
  try {
    if (scalarKind === "decimal" && typeof value === "string") return normalizeDecimalValue(value)
    if ((scalarKind === "date" || scalarKind === "timestamp") && isTemporalValue(value)) {
      return normalizeSchemaValue(scalarKind, value, "predicate value", NO_VALUE_TYPES)
    }
  } catch {
    return value
  }

  return value
}

const NO_VALUE_TYPES: ReadonlyMap<string, ValueType> = new Map()

function isTemporalValue(value: unknown): value is string | Date {
  return typeof value === "string" || value instanceof Date
}

function resolveCommonQueryScalarKind(
  schemas: readonly Schema[],
  propertyId: string,
  path: string,
  ctx: QueryValidationContext
): QueryScalarKind | undefined {
  const scalarKinds = schemas.map(queryScalarKindForSchema)
  if (scalarKinds.length === 0 || scalarKinds.some((kind) => kind === undefined)) {
    return undefined
  }

  const resolvedKinds = new Set(scalarKinds)
  if (resolvedKinds.size === 1) return scalarKinds[0]

  addIssue(
    ctx,
    path,
    "incompatible_property_scalar_kinds",
    `Property '${propertyId}' resolves to incompatible scalar schemas: ${[...resolvedKinds].join(
      ", "
    )}`
  )
  return undefined
}

function validatePredicateValue(
  propertyId: string,
  op: ObjectQueryPredicate["op"],
  value: unknown,
  shape: ObjectQueryResultShape,
  path: string,
  ctx: QueryValidationContext
): void {
  const placeholder = readerPlaceholderOf(value)
  if (placeholder) {
    validateReaderPlaceholder(placeholder, propertyId, op, shape, path, ctx)
    return
  }

  for (const { objectType, property } of getPropertiesForResult(propertyId, shape, path, ctx, {
    reportMissing: false,
  })) {
    try {
      validatePropertyValue(property, value, `${objectType.id}.${property.id}`, ctx.valueTypesById)
    } catch (error) {
      addIssue(
        ctx,
        path,
        "invalid_predicate_value",
        error instanceof Error
          ? error.message
          : `Invalid value for property '${property.id}' on '${objectType.id}'`
      )
    }
  }
}

function validateContainsValue(
  propertyId: string,
  value: unknown,
  shape: ObjectQueryResultShape,
  path: string,
  ctx: QueryValidationContext
): void {
  const placeholder = readerPlaceholderOf(value)
  if (placeholder) {
    validateReaderPlaceholder(placeholder, propertyId, "contains", shape, path, ctx)
    return
  }

  for (const { objectType, property } of getPropertiesForResult(propertyId, shape, path, ctx, {
    reportMissing: false,
  })) {
    const schema = resolveSchemaForProperty(property, objectType.id, ctx, path)
    if (!schema) continue

    if (typeof schema === "string") {
      if (isContainsSchema(schema)) {
        if (typeof value !== "string") {
          addIssue(
            ctx,
            path,
            "invalid_contains_value",
            `Predicate 'contains' value for '${objectType.id}.${property.id}' must be a string`
          )
        }
      }
      continue
    }

    if (schema.type === "array") {
      try {
        validateSchemaValue(
          schema.items,
          value,
          `${objectType.id}.${property.id}[]`,
          ctx.valueTypesById
        )
      } catch (error) {
        addIssue(
          ctx,
          path,
          "invalid_contains_value",
          error instanceof Error
            ? error.message
            : `Invalid contains value for '${objectType.id}.${property.id}'`
        )
      }
      continue
    }

    if (schema.type === "map" && typeof value !== "string") {
      addIssue(
        ctx,
        path,
        "invalid_contains_value",
        `Predicate 'contains' value for '${objectType.id}.${property.id}' must be a map key string`
      )
    }
  }
}

/** Where a value standing for the reader may be compared, and how its issues name it. */
interface ReaderPlaceholder {
  readonly name: string
  readonly references: "userRef" | "groupRef"
  readonly builder: string
  readonly operators: readonly ObjectQueryPredicate["op"][]
  /** `operators`, as an issue lists them. */
  readonly operatorList: string
  readonly operatorIssue: string
  readonly propertyIssue: string
}

const CURRENT_USER_PLACEHOLDER: ReaderPlaceholder = {
  name: "currentUser()",
  references: "userRef",
  builder: "ref.user()",
  operators: ["eq", "neq", "in", "contains"],
  operatorList: "eq, neq, in, or contains",
  operatorIssue: "current_user_operator_not_supported",
  propertyIssue: "current_user_requires_user_reference",
}

// A reader may belong to several groups, so `eq` and `neq` with all of them would mean nothing.
const CURRENT_GROUPS_PLACEHOLDER: ReaderPlaceholder = {
  name: "currentGroups()",
  references: "groupRef",
  builder: "ref.group()",
  operators: ["in", "contains"],
  operatorList: "in, or contains on a list",
  operatorIssue: "current_groups_operator_not_supported",
  propertyIssue: "current_groups_requires_group_reference",
}

function readerPlaceholderOf(value: unknown): ReaderPlaceholder | undefined {
  if (isCurrentUser(value)) return CURRENT_USER_PLACEHOLDER
  return isCurrentGroups(value) ? CURRENT_GROUPS_PLACEHOLDER : undefined
}

/**
 * `currentUser()` and `currentGroups()` stand for references: the executor replaces them with the
 * reader's after validation, so they compare only where such a reference does. `contains` takes
 * them on a list of references, the other operators on a single one.
 */
function validateReaderPlaceholder(
  placeholder: ReaderPlaceholder,
  propertyId: string,
  op: ObjectQueryPredicate["op"],
  shape: ObjectQueryResultShape,
  path: string,
  ctx: QueryValidationContext
): void {
  const { name, builder } = placeholder
  if (!placeholder.operators.includes(op)) {
    addIssue(
      ctx,
      path,
      placeholder.operatorIssue,
      `Predicate '${op}' cannot compare ${name}; use ${placeholder.operatorList}.`
    )
    return
  }

  for (const { objectType, property } of getPropertiesForResult(propertyId, shape, path, ctx, {
    reportMissing: false,
  })) {
    if (holdsReferences(property.schema, placeholder.references, op === "contains", ctx)) continue

    addIssue(
      ctx,
      path,
      placeholder.propertyIssue,
      op === "contains"
        ? `${name} can only be found in a list of ${builder} values; '${objectType.id}.${property.id}' is not one.`
        : `${name} can only be compared with a ${builder} property; '${objectType.id}.${property.id}' is not one.`
    )
  }
}

/** Whether the schema is such a reference or, for `contains`, a list of them. */
function holdsReferences(
  schema: Schema,
  references: ReaderPlaceholder["references"],
  list: boolean,
  ctx: QueryValidationContext
): boolean {
  const resolved = resolveValueTypeRefs(schema, ctx.valueTypesById)
  if (!list) return resolved === references

  if (typeof resolved !== "object" || resolved.type !== "array") return false
  return resolveValueTypeRefs(resolved.items, ctx.valueTypesById) === references
}

function validateTextQuery(
  query: string,
  fields: readonly string[] | undefined,
  shape: ObjectQueryResultShape,
  admissionState: ObjectQueryAdmissionState,
  path: string,
  ctx: QueryValidationContext
): TextFieldResolution {
  if (query.trim().length === 0) {
    addIssue(ctx, path, "empty_text_query", "Text query must not be empty")
  }

  const fieldsByObjectType: Record<string, string[]> | undefined = fields ? undefined : {}

  for (const objectType of getObjectTypesForResult(shape, ctx)) {
    const fieldIds = fields ?? objectType.search?.defaultText
    if (!fieldIds || fieldIds.length === 0) {
      addIssue(
        ctx,
        path,
        "missing_text_fields",
        `Object type '${objectType.id}' must define search.defaultText or the text query must specify fields`
      )
      continue
    }

    const admitted = admitTextFields(fieldIds, fields === undefined, {
      state: admissionState,
      objectTypeId: objectType.id,
      path: `${path}.fields`,
      ctx,
    })
    if (fieldsByObjectType) fieldsByObjectType[objectType.id] = uniqueStrings(admitted)

    for (const fieldId of fieldIds) {
      const property = getProperty(objectType, fieldId)
      if (!property) {
        addIssue(
          ctx,
          path,
          "unknown_text_field",
          `Text query references unknown property '${fieldId}' on '${objectType.id}'`
        )
        continue
      }

      assertStaticSearchProperty(objectType.id, property, "text query", path, ctx)
      assertQueryFlag(objectType.id, property, "text", "text query", path, ctx)
      const schema = resolveSchemaForProperty(property, objectType.id, ctx, path)
      if (schema && !isTextSchema(schema)) {
        addIssue(
          ctx,
          path,
          "text_field_not_string_like",
          `Text query field '${fieldId}' on '${objectType.id}' must be string-like`
        )
      }
    }
  }

  return fieldsByObjectType ? { fieldsByObjectType } : {}
}

/**
 * Admit the fields a text query searches. Every explicit field must be admitted. Default fields
 * come from the type's search profile, so a reader that cannot use one searches the others
 * instead; only a type left with no usable default field is denied.
 */
function admitTextFields(
  fieldIds: readonly string[],
  defaults: boolean,
  input: {
    readonly state: ObjectQueryAdmissionState
    readonly objectTypeId: string
    readonly path: string
    readonly ctx: QueryValidationContext
  }
): readonly string[] {
  const admitted: string[] = []
  let firstDenial: Error | undefined
  for (const fieldId of fieldIds) {
    const denial = input.ctx.admission.property({
      state: input.state,
      propertyId: fieldId,
      objectTypeId: input.objectTypeId,
      use: "text",
      path: input.path,
    })
    if (!denial) {
      admitted.push(fieldId)
    } else if (!defaults) {
      recordAdmissionDenial(input.ctx, denial)
    } else {
      firstDenial ??= denial
    }
  }
  if (admitted.length === 0 && firstDenial) recordAdmissionDenial(input.ctx, firstDenial)
  return admitted
}

function validateVectorProfileQuery(
  query: ObjectQueryVector,
  shape: ObjectQueryResultShape,
  state: ObjectQueryAdmissionState,
  path: string,
  ctx: QueryValidationContext
): ObjectQueryVector {
  const types = getObjectTypesForResult(shape, ctx)
  if (
    types.length !== 1 ||
    !Number.isSafeInteger(query.k) ||
    query.k < 1 ||
    query.k > MAX_VECTOR_K
  ) {
    addIssue(
      ctx,
      path,
      "invalid_vector_profile_query",
      `Vector search requires one type, one profile and k between 1 and ${MAX_VECTOR_K}`
    )
    return query
  }
  const objectType = types[0]!
  const profile =
    query.profile === undefined ? undefined : objectType.search?.vectors?.[query.profile]
  if (!profile) {
    addIssue(ctx, path, "unknown_vector_profile", `Unknown vector profile: ${query.profile}`)
    return query
  }
  for (const propertyId of profile.source)
    admitProperty(ctx, { state, propertyId, objectTypeId: objectType.id, use: "vector", path })
  let values = query.vector
  try {
    if (typeof values === "string") {
      if (!values.trim() || values.length > 8000) {
        throw new Error("Vector search text must be nonempty and at most 8000 characters.")
      }
    } else {
      values = normalizeVector(values, profile.model.definition.dimensions)
    }
  } catch (error) {
    addIssue(ctx, path, "invalid_vector", error instanceof Error ? error.message : "Invalid vector")
  }
  return {
    ...query,
    vector: values,
    source: [...profile.source],
    configuration: vectorConfiguration(profile),
  }
}

function validateTraverse(
  linkId: string,
  direction: "outgoing" | "incoming",
  sourceObjectTypeId: string | undefined,
  shape: ObjectQueryResultShape,
  path: string,
  ctx: QueryValidationContext
): ObjectQueryResultShape {
  if (!linkId) {
    addIssue(ctx, path, "missing_link_id", "traverse.linkId is required")
    return { objectTypeIds: [] }
  }

  if (direction === "outgoing") {
    if (sourceObjectTypeId !== undefined) {
      addIssue(
        ctx,
        path,
        "traverse_source_not_applicable",
        "traverse.sourceObjectTypeId only applies to incoming traversal"
      )
    }
    return validateOutgoingTraverse(linkId, shape, path, ctx)
  }

  return validateIncomingTraverse(linkId, sourceObjectTypeId, shape, path, ctx)
}

function validateOutgoingTraverse(
  linkId: string,
  shape: ObjectQueryResultShape,
  path: string,
  ctx: QueryValidationContext
): ObjectQueryResultShape {
  const targetTypeIds: string[] = []

  for (const objectType of getObjectTypesForResult(shape, ctx)) {
    const link = objectType.links.find((candidate) => candidate.id === linkId)
    if (!link) {
      addIssue(
        ctx,
        path,
        "unknown_link",
        `Outgoing traversal references unknown link '${linkId}' on '${objectType.id}'`
      )
      continue
    }

    if (link.targetObjectTypeId === "*") {
      addIssue(
        ctx,
        path,
        "wildcard_traverse_target",
        `Outgoing traversal over wildcard link '${objectType.id}.${linkId}' cannot infer a target object type`
      )
      continue
    }

    const declaredTargets = Array.isArray(link.targetObjectTypeId)
      ? link.targetObjectTypeId
      : [link.targetObjectTypeId]

    for (const targetId of declaredTargets) {
      if (!ctx.ontology.getObjectTypeById(targetId)) {
        addIssue(
          ctx,
          path,
          "unknown_link_target",
          `Outgoing traversal over '${objectType.id}.${linkId}' targets unknown object type '${targetId}'`
        )
      } else {
        targetTypeIds.push(targetId)
      }
    }
  }

  const objectTypeIds = uniqueStrings(targetTypeIds)
  touchLinkTargets(objectTypeIds, ctx)
  return { objectTypeIds }
}

function validateIncomingTraverse(
  linkId: string,
  sourceObjectTypeId: string | undefined,
  shape: ObjectQueryResultShape,
  path: string,
  ctx: QueryValidationContext
): ObjectQueryResultShape {
  let candidateTypes = ctx.ontology.listObjectTypes()
  if (sourceObjectTypeId !== undefined) {
    const sourceType = ctx.ontology.getObjectTypeById(sourceObjectTypeId)
    if (!sourceType) {
      addIssue(
        ctx,
        path,
        "unknown_traverse_source",
        `Incoming traversal references unknown source object type '${sourceObjectTypeId}'`
      )
      return { objectTypeIds: [] }
    }
    candidateTypes = [sourceType]
  }

  const sourceTypeIds: string[] = []

  for (const sourceType of candidateTypes) {
    const link = sourceType.links.find((candidate) => candidate.id === linkId)
    if (!link) continue

    if (link.targetObjectTypeId === "*") {
      sourceTypeIds.push(sourceType.id)
      continue
    }

    const matches = shape.objectTypeIds.some((targetTypeId) =>
      ctx.ontology.isValidLinkTarget(link.targetObjectTypeId, targetTypeId)
    )
    if (matches) sourceTypeIds.push(sourceType.id)
  }

  if (sourceTypeIds.length === 0) {
    addIssue(
      ctx,
      path,
      "incoming_link_not_found",
      `Incoming traversal found no source object types with link '${linkId}' targeting ${shape.objectTypeIds.join(
        " | "
      )}`
    )
  }

  return { objectTypeIds: uniqueStrings(sourceTypeIds) }
}

function validateExpansions(
  expansions: readonly ObjectExpansion[],
  shape: ObjectQueryResultShape,
  admissionState: ObjectQueryAdmissionState,
  path: string,
  ctx: QueryValidationContext,
  usersAllowed: boolean
): ObjectExpansion[] {
  return expansions.map((expansion, index) =>
    validateExpansion(expansion, shape, admissionState, `${path}[${index}]`, ctx, usersAllowed)
  )
}

function validateExpansion(
  expansion: ObjectExpansion,
  shape: ObjectQueryResultShape,
  admissionState: ObjectQueryAdmissionState,
  path: string,
  ctx: QueryValidationContext,
  usersAllowed: boolean
): ObjectExpansion {
  if (!expansion.linkId) {
    addIssue(ctx, path, "missing_expand_link", "expand.linkId is required")
    return expansion
  }

  const targetShape =
    expansion.direction === "incoming"
      ? resolveIncomingExpansionTargets(
          expansion.linkId,
          expansion.sourceObjectTypeId,
          shape,
          path,
          ctx
        )
      : resolveOutgoingExpansionTargets(
          expansion.linkId,
          expansion.sourceObjectTypeId,
          shape,
          path,
          ctx
        )
  const targetAdmissionState = admitTransition(
    ctx,
    ctx.admission.edge({
      state: admissionState,
      result: targetShape,
      linkId: expansion.linkId,
      direction: expansion.direction,
      sourceObjectTypeId: expansion.sourceObjectTypeId,
      use: "expand",
      path,
    })
  )

  // Expansion targets are touched types: the principal must be able to `view`
  // every type a query hydrates, exactly like `start`/`traverse`. `dispatch`'s
  // automatic fold only covers result types, and expansion targets are not in
  // the result — so add them here (recursively, via the nested call below).
  for (const targetTypeId of targetShape.objectTypeIds) {
    ctx.touchedObjectTypeIds.add(targetTypeId)
  }

  validateExpansionLimit(expansion.limit, path, ctx)
  const orderBy = expansion.orderBy
    ? validateSortFields(
        expansion.orderBy,
        targetShape,
        targetAdmissionState,
        "expand.orderBy",
        `${path}.orderBy`,
        ctx
      )
    : undefined
  const expand = expansion.expand
    ? validateExpansions(
        expansion.expand,
        targetShape,
        targetAdmissionState,
        `${path}.expand`,
        ctx,
        usersAllowed
      )
    : undefined
  validateUserExpansions(expansion.users, targetShape, `${path}.users`, ctx, usersAllowed)

  return { ...withLinkEndpoints(expansion, shape, ctx), orderBy, expand }
}

/**
 * Replaces any value the caller sent: only the ontology says what a link can reach. Whatever a
 * provider is told to read counts as touched, so a read grant is checked for each of them.
 */
function withLinkEndpoints<TLink extends ObjectQueryTraverse | ObjectExpansion>(
  link: TLink,
  parents: ObjectQueryResultShape,
  ctx: QueryValidationContext
): TLink {
  if (!ctx.resolveLinkEndpoints) return link

  const { endpointObjectTypeIds: _authored, ...rest } = link
  const endpoints = resolveLinkEndpoints(link, parents, ctx)
  if (!endpoints) return rest as TLink

  for (const objectTypeId of endpoints) ctx.touchedObjectTypeIds.add(objectTypeId)
  return { ...rest, endpointObjectTypeIds: endpoints } as TLink
}

/**
 * Every type a link can reach, which authorization then checks: a parent can be any subtype, and a
 * subtype can override the link. Returns undefined when the ontology cannot name them all, which
 * leaves a provider scanning every type.
 */
function resolveLinkEndpoints(
  link: Pick<ObjectExpansion, "linkId" | "direction" | "sourceObjectTypeId">,
  parents: ObjectQueryResultShape,
  ctx: QueryValidationContext
): readonly string[] | undefined {
  const parentIds = withSubtypes(parents.objectTypeIds, ctx)
  if (parentIds.length === 0) return undefined

  if (link.direction === "incoming") {
    if (link.sourceObjectTypeId !== undefined) return [link.sourceObjectTypeId]

    const sources = ctx.ontology
      .listObjectTypes()
      .filter((type) => {
        const declared = type.links.find((candidate) => candidate.id === link.linkId)
        return (
          declared !== undefined &&
          parentIds.some((id) => ctx.ontology.isValidLinkTarget(declared.targetObjectTypeId, id))
        )
      })
      .map((type) => type.id)
    return sources.length > 0 ? sources : undefined
  }

  const targets = new Set<string>()
  for (const parentId of parentIds) {
    const declared = ctx.ontology
      .getObjectTypeById(parentId)
      ?.links.find((candidate) => candidate.id === link.linkId)?.targetObjectTypeId
    if (declared === undefined) continue

    const reachable = linkTargetObjectTypeIds(declared, ctx.ontology)
    if (!reachable) return undefined
    for (const id of reachable) targets.add(id)
  }
  return targets.size > 0 ? [...targets] : undefined
}

/**
 * Each expanded user property must be a `ref.user()` property, or an array of them, on at least
 * one type of the shape, like an expanded link. Telemetry cannot hold user references.
 *
 * No admission sees it: a profile is never returned to a delegated reader, and a marked value the
 * reader cannot read is removed before its profile would be looked up.
 *
 * `usersAllowed` is false under any expand but the outermost one, at every depth.
 */
function validateUserExpansions(
  users: readonly string[] | undefined,
  shape: ObjectQueryResultShape,
  path: string,
  ctx: QueryValidationContext,
  usersAllowed: boolean
): void {
  if (users === undefined) return

  if (!Array.isArray(users)) {
    addIssue(ctx, path, "invalid_user_expansion", "expand.users must be an array of property ids")
    return
  }

  if (!usersAllowed && users.length > 0) {
    addIssue(
      ctx,
      path,
      "invalid_user_expansion",
      "Only the outermost expand can expand user properties; a set operand cannot."
    )
    return
  }

  users.forEach((propertyId, index) => {
    const propertyPath = `${path}[${index}]`

    if (typeof propertyId !== "string" || propertyId.length === 0) {
      addIssue(ctx, propertyPath, "invalid_user_expansion", "expand.users ids must not be empty")
      return
    }

    const declared = getPropertiesForResult(propertyId, shape, propertyPath, ctx, {
      reportMissing: false,
    })
    if (declared.length === 0) {
      addIssue(
        ctx,
        propertyPath,
        "unknown_property",
        `Expansion references property '${propertyId}' not present on result type ${shape.objectTypeIds.join(
          " | "
        )} (an expand abandoned by a later traverse?)`
      )
      return
    }

    for (const { objectType, property } of declared) {
      if (isUserRefPropertySchema(property.schema)) continue
      addIssue(
        ctx,
        propertyPath,
        "invalid_user_expansion",
        `Property '${propertyId}' on '${objectType.id}' is not a ref.user() property; expand() takes a link or a user property.`
      )
    }
  })
}

/**
 * A projection that leaves out an expanded user property would make its profile read as "no
 * user". Refuse it instead.
 */
function validateUserExpansionsProjected(
  users: readonly string[] | undefined,
  input: ObjectQuery,
  path: string,
  ctx: QueryValidationContext
): void {
  if (!Array.isArray(users)) return

  const projected = projectedProperties(input)
  if (projected === undefined) return

  users.forEach((propertyId, index) => {
    if (projected.includes(propertyId)) return
    addIssue(
      ctx,
      `${path}[${index}]`,
      "invalid_user_expansion",
      `Expanded user property '${propertyId}' must be projected too.`
    )
  })
}

/**
 * The properties a row keeps, from the projections below the expand on the same result type, or
 * `undefined` when every property is kept. A set keeps only what each operand keeps.
 */
function projectedProperties(query: ObjectQuery): readonly string[] | undefined {
  switch (query.kind) {
    case "project":
      return query.properties
    case "set":
      return keptByEveryOperand(query.inputs.map(projectedProperties))
    case "filter":
    case "text":
    case "vector":
    case "rerank":
    case "sort":
    case "limit":
    case "page":
      return projectedProperties(query.input)
    default:
      return undefined
  }
}

// An operand without a projection keeps every property, so it narrows nothing.
function keptByEveryOperand(
  projections: readonly (readonly string[] | undefined)[]
): readonly string[] | undefined {
  const projected = projections.filter((properties) => properties !== undefined)
  if (projected.length === 0) return undefined

  return projected.reduce((kept, properties) =>
    kept.filter((propertyId) => properties.includes(propertyId))
  )
}

function resolveOutgoingExpansionTargets(
  linkId: string,
  sourceObjectTypeId: string | undefined,
  shape: ObjectQueryResultShape,
  path: string,
  ctx: QueryValidationContext
): ObjectQueryResultShape {
  if (sourceObjectTypeId !== undefined) {
    addIssue(
      ctx,
      path,
      "expand_source_not_applicable",
      "expand.sourceObjectTypeId only applies to incoming expansion"
    )
  }

  const targetTypeIds: string[] = []
  let foundOnAnyType = false

  for (const objectType of getObjectTypesForResult(shape, ctx)) {
    const link = objectType.links.find((candidate) => candidate.id === linkId)
    if (!link) continue
    foundOnAnyType = true

    if (link.targetObjectTypeId === "*") {
      addIssue(
        ctx,
        path,
        "wildcard_expand_target",
        `Expansion over wildcard link '${objectType.id}.${linkId}' cannot infer a target object type`
      )
      continue
    }

    const declaredTargets = Array.isArray(link.targetObjectTypeId)
      ? link.targetObjectTypeId
      : [link.targetObjectTypeId]

    for (const targetId of declaredTargets) {
      if (!ctx.ontology.getObjectTypeById(targetId)) {
        addIssue(
          ctx,
          path,
          "unknown_expand_target",
          `Expansion over '${objectType.id}.${linkId}' targets unknown object type '${targetId}'`
        )
      } else {
        targetTypeIds.push(targetId)
      }
    }
  }

  // A link absent from every result type is the "abandoned by a later traverse"
  // case: expands hoist above traverse, so an expand on a type the traverse
  // replaced cannot resolve its link on the final result type.
  if (!foundOnAnyType) {
    addIssue(
      ctx,
      path,
      "unknown_expand_link",
      `Expansion references link '${linkId}' not present on result type ${shape.objectTypeIds.join(
        " | "
      )} (an expand abandoned by a later traverse?)`
    )
  }

  const objectTypeIds = uniqueStrings(targetTypeIds)
  touchLinkTargets(objectTypeIds, ctx)
  return { objectTypeIds }
}

/**
 * Following a link outgoing reads every subtype of its declared targets: links accept subtype
 * targets and storage follows them by link id alone. Authorize those reads like a `start` that
 * includes subtypes; the result shape keeps the declared targets that later nodes validate against.
 * Incoming edges already name every source type they can return: storage matches a pinned
 * `sourceObjectTypeId` exactly, and otherwise subtypes inherit the link.
 */
function touchLinkTargets(objectTypeIds: readonly string[], ctx: QueryValidationContext): void {
  for (const objectTypeId of withSubtypes(objectTypeIds, ctx)) {
    ctx.touchedObjectTypeIds.add(objectTypeId)
  }
}

function resolveIncomingExpansionTargets(
  linkId: string,
  sourceObjectTypeId: string | undefined,
  shape: ObjectQueryResultShape,
  path: string,
  ctx: QueryValidationContext
): ObjectQueryResultShape {
  let candidateTypes = ctx.ontology.listObjectTypes()
  if (sourceObjectTypeId !== undefined) {
    const sourceType = ctx.ontology.getObjectTypeById(sourceObjectTypeId)
    if (!sourceType) {
      addIssue(
        ctx,
        path,
        "unknown_expand_source",
        `Incoming expansion references unknown source object type '${sourceObjectTypeId}'`
      )
      return { objectTypeIds: [] }
    }
    candidateTypes = [sourceType]
  }

  const sourceTypeIds: string[] = []

  for (const sourceType of candidateTypes) {
    const link = sourceType.links.find((candidate) => candidate.id === linkId)
    if (!link) continue

    if (link.targetObjectTypeId === "*") {
      sourceTypeIds.push(sourceType.id)
      continue
    }

    const matches = shape.objectTypeIds.some((targetTypeId) =>
      ctx.ontology.isValidLinkTarget(link.targetObjectTypeId, targetTypeId)
    )
    if (matches) sourceTypeIds.push(sourceType.id)
  }

  if (sourceTypeIds.length === 0) {
    addIssue(
      ctx,
      path,
      "incoming_expand_link_not_found",
      `Incoming expansion found no source object types with link '${linkId}' targeting ${shape.objectTypeIds.join(
        " | "
      )}`
    )
  }

  return { objectTypeIds: uniqueStrings(sourceTypeIds) }
}

function validateExpansionLimit(
  limit: number | undefined,
  path: string,
  ctx: QueryValidationContext
): void {
  if (limit === undefined) return
  if (!Number.isInteger(limit) || limit < 0) {
    addIssue(
      ctx,
      `${path}.limit`,
      "invalid_expand_limit",
      "expand.limit must be a non-negative integer"
    )
  }
}

function validateSet(
  inputs: readonly ObjectQuery[],
  op: "union" | "intersect" | "subtract",
  path: string,
  ctx: QueryValidationContext
): QueryValidationResult {
  if (inputs.length === 0) {
    addIssue(ctx, path, "empty_set", `Set operation '${op}' must include at least one input`)
    return {
      result: { objectTypeIds: [] },
      query: { kind: "set", op, inputs },
      admissionState: ctx.admission.empty(),
    }
  }

  const results = inputs.map((input, index) =>
    validateQueryNode(input, `${path}.inputs[${index}]`, ctx)
  )
  const first = results[0]?.result ?? { objectTypeIds: [] }
  const expected = keyForTypeIds(first.objectTypeIds)

  results.forEach((result, index) => {
    if (keyForTypeIds(result.result.objectTypeIds) !== expected) {
      addIssue(
        ctx,
        `${path}.inputs[${index}]`,
        "incompatible_set_input",
        `Set operation '${op}' inputs must produce the same object type set`
      )
    }
  })

  return {
    result: first,
    query: { kind: "set", op, inputs: results.map((result) => result.query) },
    admissionState: ctx.admission.set({
      op,
      states: results.map((result) => result.admissionState),
      path,
    }),
  }
}

function validateSortFields(
  fields: readonly ObjectQuerySortField[],
  shape: ObjectQueryResultShape,
  admissionState: ObjectQueryAdmissionState,
  use: Extract<ObjectQueryPropertyUse, "sort" | "expand.orderBy">,
  path: string,
  ctx: QueryValidationContext
): ObjectQuerySortField[] {
  if (fields.length === 0) {
    addIssue(ctx, path, "empty_sort", "Sort must include at least one field")
    return []
  }

  const seen = new Set<string>()
  return fields.map((field, index) => {
    if (field.direction && field.direction !== "asc" && field.direction !== "desc") {
      addIssue(
        ctx,
        `${path}.fields[${index}]`,
        "invalid_sort_direction",
        "Sort direction must be asc or desc"
      )
    }

    const key = field.kind === "property" ? `property:${field.propertyId}` : "relevance"
    if (seen.has(key)) {
      addIssue(
        ctx,
        `${path}.fields[${index}]`,
        "duplicate_sort_field",
        `Duplicate sort field '${key}'`
      )
    }
    seen.add(key)

    if (field.kind === "relevance") return field

    admitProperty(ctx, {
      state: admissionState,
      propertyId: field.propertyId,
      use,
      path: `${path}.fields[${index}]`,
    })

    const { scalarKind: _authoredScalarKind, ...authoredField } = field

    const schemas: Schema[] = []

    for (const { objectType, property } of getPropertiesForResult(
      field.propertyId,
      shape,
      `${path}.fields[${index}]`,
      ctx
    )) {
      if (property.query?.searchable !== true || property.query.sortable !== true) {
        addIssue(
          ctx,
          `${path}.fields[${index}]`,
          "property_not_sortable",
          `Property '${property.id}' on '${objectType.id}' must set query.searchable: true and query.sortable: true before it can be sorted`
        )
        continue
      }

      const schema = resolveSchemaForProperty(
        property,
        objectType.id,
        ctx,
        `${path}.fields[${index}]`
      )
      if (schema) schemas.push(schema)
      if (schema && !isSortableSchema(schema)) {
        addIssue(
          ctx,
          `${path}.fields[${index}]`,
          "sort_field_not_orderable",
          `Sort field '${property.id}' on '${objectType.id}' is not orderable`
        )
      }
    }

    const scalarKind = resolveCommonQueryScalarKind(
      schemas,
      field.propertyId,
      `${path}.fields[${index}]`,
      ctx
    )
    return { ...authoredField, ...(scalarKind ? { scalarKind } : {}) }
  })
}

function validateLimit(limit: number, path: string, ctx: QueryValidationContext): void {
  if (!Number.isInteger(limit) || limit < 0) {
    addIssue(ctx, path, "invalid_limit", "limit must be a non-negative integer")
  } else if (limit > ctx.maxLimit) {
    addIssue(ctx, path, "limit_too_large", `limit must be <= ${ctx.maxLimit}`)
  }
}

function validatePage(
  pageSize: number,
  pageToken: string | undefined,
  path: string,
  ctx: QueryValidationContext
): void {
  if (!Number.isInteger(pageSize) || pageSize <= 0) {
    addIssue(ctx, path, "invalid_page_size", "pageSize must be a positive integer")
  } else if (pageSize > ctx.maxPageSize) {
    addIssue(ctx, path, "page_size_too_large", `pageSize must be <= ${ctx.maxPageSize}`)
  }

  if (pageToken !== undefined && pageToken.length === 0) {
    addIssue(ctx, path, "empty_page_token", "pageToken must not be empty when provided")
  }
}

function validateProjection(
  properties: readonly string[] | undefined,
  shape: ObjectQueryResultShape,
  admissionState: ObjectQueryAdmissionState,
  path: string,
  ctx: QueryValidationContext
): void {
  if (!properties) return
  if (properties.length === 0) {
    addIssue(ctx, path, "empty_projection", "project.properties must not be empty when provided")
  }

  const seen = new Set<string>()
  properties.forEach((propertyId, index) => {
    admitProperty(ctx, {
      state: admissionState,
      propertyId,
      use: "project",
      path: `${path}.properties[${index}]`,
    })
    if (seen.has(propertyId)) {
      addIssue(
        ctx,
        `${path}.properties[${index}]`,
        "duplicate_projection_property",
        `Duplicate projected property '${propertyId}'`
      )
    }
    seen.add(propertyId)
    getPropertiesForResult(propertyId, shape, `${path}.properties[${index}]`, ctx)
  })
}

function getObjectTypesForResult(
  shape: ObjectQueryResultShape,
  ctx: QueryValidationContext
): ObjectType[] {
  const objectTypes: ObjectType[] = []
  for (const objectTypeId of shape.objectTypeIds) {
    const objectType = ctx.ontology.getObjectTypeById(objectTypeId)
    if (objectType) objectTypes.push(objectType)
  }
  return objectTypes
}

function getPropertiesForResult(
  propertyId: string,
  shape: ObjectQueryResultShape,
  path: string,
  ctx: QueryValidationContext,
  options: { reportMissing?: boolean } = {}
): { objectType: ObjectType; property: Property }[] {
  const results: { objectType: ObjectType; property: Property }[] = []

  for (const objectType of getObjectTypesForResult(shape, ctx)) {
    const property = getProperty(objectType, propertyId)
    if (!property) {
      if (options.reportMissing === false) {
        continue
      }
      addIssue(
        ctx,
        path,
        "unknown_property",
        `Property '${propertyId}' does not exist on object type '${objectType.id}'${knownProperties(objectType.id, ctx)}`
      )
      continue
    }
    results.push({ objectType, property })
  }

  return results
}

/** How many property names an unknown-property issue lists. */
const KNOWN_PROPERTIES_LISTED = 25

/**
 * The properties the caller may have meant, as its discovery shows them: none on a type it does
 * not view, and only those a share selects.
 */
function knownProperties(objectTypeId: string, ctx: QueryValidationContext): string {
  const ids = discoveredPropertyIds(objectTypeId, ctx) ?? []
  if (ids.length === 0) return ""
  const listed = ids.slice(0, KNOWN_PROPERTIES_LISTED).join(", ")
  const more =
    ids.length > KNOWN_PROPERTIES_LISTED ? `, and ${ids.length - KNOWN_PROPERTIES_LISTED} more` : ""
  return `; its properties are ${listed}${more}`
}

/** The properties the caller's discovery shows on a type, or undefined on a type it does not show. */
function discoveredPropertyIds(
  objectTypeId: string,
  ctx: QueryValidationContext
): readonly string[] | undefined {
  return ctx.discovery?.getObjectTypeById(objectTypeId)?.properties.map(({ id }) => id)
}

function getProperty(objectType: ObjectType, propertyId: string): Property | undefined {
  return objectType.properties.find((property) => property.id === propertyId)
}

function assertStaticSearchProperty(
  objectTypeId: string,
  property: Property,
  context: string,
  path: string,
  ctx: QueryValidationContext
): void {
  if (property.mode === "telemetry") {
    addIssue(
      ctx,
      path,
      "telemetry_search_property",
      `${context} references telemetry property '${property.id}' on '${objectTypeId}'. Search can only reference static properties because telemetry latest values are not object-query indexed.`
    )
  }
}

function assertQueryFlag(
  objectTypeId: string,
  property: Property,
  flag: "text",
  context: string,
  path: string,
  ctx: QueryValidationContext
): void {
  if (property.query?.searchable === true && property.query[flag] === true) return
  addIssue(
    ctx,
    path,
    "query_field_not_enabled",
    `${context} field '${property.id}' on '${objectTypeId}' must set query.searchable: true and query.${flag}: true`
  )
}

function resolveSchemaForProperty(
  property: Property,
  objectTypeId: string,
  ctx: QueryValidationContext,
  path: string
): Schema | null {
  try {
    return resolveSchema(property.schema, ctx.valueTypesById)
  } catch (error) {
    addIssue(
      ctx,
      path,
      "unresolved_property_schema",
      error instanceof Error
        ? error.message
        : `Could not resolve schema for '${objectTypeId}.${property.id}'`
    )
    return null
  }
}

function resolveSchema(
  schema: Schema,
  valueTypesById: ReadonlyMap<string, ValueType>,
  seenValueTypeIds = new Set<string>()
): Schema {
  if (typeof schema === "string") return schema
  if (schema.type !== "valueTypeRef") return schema
  if (seenValueTypeIds.has(schema.valueTypeId)) {
    throw new Error(`Circular valueTypeRef '${schema.valueTypeId}'`)
  }

  const resolved = schema._resolved ?? valueTypesById.get(schema.valueTypeId)?.schema
  if (!resolved) {
    throw new Error(`Unknown valueTypeRef '${schema.valueTypeId}'`)
  }

  seenValueTypeIds.add(schema.valueTypeId)
  return resolveSchema(resolved, valueTypesById, seenValueTypeIds)
}

/**
 * A predicate on a property that cannot be filtered. Only the property's author can change its
 * `query` flags, so the message also says what the type does accept: whoever wrote the query, a
 * person or an agent, can then rewrite it in one step.
 *
 * Validation runs before the grants are checked, so what the type accepts is read from the
 * caller's discovery, like an unknown property's list: nothing on a type it does not view, and
 * only the properties a share selects.
 */
function notFilterableMessage(
  objectType: ObjectType,
  property: Property,
  ctx: QueryValidationContext
): string {
  const refusal = `Property '${property.id}' on '${objectType.id}' is not filterable, so predicates cannot use it (its definition would need query.searchable: true and query.filterable: true).`

  const discovered = discoveredPropertyIds(objectType.id, ctx)
  if (discovered === undefined) return refusal

  const shown = new Set(discovered)
  const filterable = objectType.properties
    .filter(
      (candidate) =>
        !candidate.primary &&
        shown.has(candidate.id) &&
        resolvePropertyQueryCapabilities(candidate, ctx.valueTypesById).operators.length > 0
    )
    .map((candidate) => `'${candidate.id}'`)

  return [
    refusal,
    ...(shown.has(property.id) &&
    resolvePropertyQueryCapabilities(property, ctx.valueTypesById).text
      ? [
          `A text query matches it: {"kind":"text","input":...,"query":"<text>","fields":["${property.id}"]}.`,
        ]
      : []),
    filterable.length === 0
      ? `Only the primary key of '${objectType.id}' is filterable.`
      : `Filterable on '${objectType.id}': ${filterable.join(", ")} and the primary key.`,
  ].join(" ")
}

function isPrimaryExactPredicate(property: Property, op: ObjectQueryPredicate["op"]): boolean {
  return property.primary === true && (op === "eq" || op === "in")
}

function keyForTypeIds(typeIds: readonly string[]): string {
  return uniqueStrings(typeIds).sort().join("\0")
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)]
}

function withSubtypes(objectTypeIds: readonly string[], ctx: QueryValidationContext): string[] {
  return uniqueStrings(objectTypeIds.flatMap((id) => [id, ...ctx.ontology.listSubTypes(id)]))
}

function admitTransition(
  ctx: QueryValidationContext,
  transition: ObjectQueryAdmissionTransition
): ObjectQueryAdmissionState {
  if (transition.denial) recordAdmissionDenial(ctx, transition.denial)
  return transition.state
}

function admitProperty(
  ctx: QueryValidationContext,
  input: Parameters<ObjectQuerySemanticAdmission["property"]>[0]
): void {
  const denial = ctx.admission.property(input)
  if (denial) recordAdmissionDenial(ctx, denial)
}

function recordAdmissionDenial(ctx: QueryValidationContext, denial: Error): void {
  // Only the first deterministic denial is observable. Keep walking so ordinary validation keeps
  // priority, but do not retain attacker-controlled messages for every rejected field or edge.
  if (ctx.admissionDenials.length === 0) ctx.admissionDenials.push(denial)
}

function addIssue(ctx: QueryValidationContext, path: string, code: string, message: string): void {
  ctx.issues.push({ path, code, message })
}
