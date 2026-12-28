import {
  facetObjects,
  type ListObjectTypesResponse,
  type ObjectQuery,
  type ObjectQueryFacetResult,
  type ObjectQueryIssue,
  type ObjectQueryPlanSummary,
  type ObjectQueryPredicate,
  type ObjectSummary,
  queryObjects,
  toObjectSummary,
} from "@sixb/client"
import { normalizeDecimalValue } from "@sixb/core/ontology"
import { groupRefId, type ProjectGroup, projectGroupLabel } from "../../../project-groups"
import { formatValue } from "./format-value"
import { humanizeIdentifier } from "./labels"

export type QueryObjectType = ListObjectTypesResponse[number]
export type QueryProperty = QueryObjectType["properties"][number]

export type QueryFilterOperator =
  | "eq"
  | "neq"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "contains"
  | "exists"
  | "missing"

export type QueryMatchMode = "all" | "any"

export interface QueryFilter {
  id: string
  propertyId: string
  operator: QueryFilterOperator
  value?: unknown
}

export interface QuerySort {
  propertyId: string
  direction: "asc" | "desc"
}

interface ObjectQueryPage {
  objects: ObjectSummary[]
  hasMore: boolean
  nextPageToken?: string
  total?: number
  plan: ObjectQueryPlanSummary
}

interface QuickFilterValue {
  value: unknown
  label: string
  count?: number
}

const filterOperatorOrder = [
  "eq",
  "neq",
  "lt",
  "lte",
  "gt",
  "gte",
  "contains",
  "exists",
  "missing",
] as const satisfies readonly QueryFilterOperator[]

export const operatorLabels: Record<QueryFilterOperator, string> = {
  eq: "is",
  neq: "is not",
  lt: "<",
  lte: "<=",
  gt: ">",
  gte: ">=",
  contains: "contains",
  exists: "exists",
  missing: "is missing",
}

class ObjectQueryError extends Error {
  readonly issues: readonly ObjectQueryIssue[]

  constructor(message: string, issues: readonly ObjectQueryIssue[] = []) {
    super(message)
    this.name = "ObjectQueryError"
    this.issues = issues
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function createFilterId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `filter-${Date.now()}-${Math.random()}`
}

export function getPropertyLabel(property: Pick<QueryProperty, "id" | "name">): string {
  return humanizeIdentifier(property.name || property.id)
}

export function isFilterableProperty(property: QueryProperty): boolean {
  return getOperatorsForProperty(property).length > 0
}

export function isSortableProperty(property: QueryProperty): boolean {
  return property.capabilities.sortable
}

export function isFacetProperty(property: QueryProperty): boolean {
  return property.capabilities.facet
}

export function schemaType(schema: unknown): string | undefined {
  if (typeof schema === "string") return schema
  if (isRecord(schema) && typeof schema.type === "string") return schema.type
  return undefined
}

export function enumValues(schema: unknown): readonly (string | number)[] | undefined {
  if (!isRecord(schema) || schema.type !== "enum" || !Array.isArray(schema.values)) return undefined
  const values = schema.values.filter(
    (value): value is string | number => typeof value === "string" || typeof value === "number"
  )
  return values.length === schema.values.length ? values : undefined
}

export function arrayItemSchema(schema: unknown): unknown {
  return isRecord(schema) && schema.type === "array" ? schema.items : undefined
}

export function isNumberSchema(schema: unknown): boolean {
  const type = schemaType(schema)
  return type === "integer" || type === "double" || type === "number"
}

function isDecimalSchema(schema: unknown): boolean {
  return schemaType(schema) === "decimal"
}

export function isBooleanSchema(schema: unknown): boolean {
  return schemaType(schema) === "boolean"
}

export function isGroupSchema(schema: unknown): boolean {
  return schemaType(schema) === "groupRef"
}

/** Whether a property holds a group, or a list of them. */
export function namesGroups(property: Pick<QueryProperty, "schema">): boolean {
  return isGroupSchema(property.schema) || isGroupSchema(arrayItemSchema(property.schema))
}

export function isDateSchema(schema: unknown): boolean {
  const type = schemaType(schema)
  return type === "date" || type === "timestamp"
}

/** Filter operators the query bar offers, in display order, from the server-resolved query capabilities. */
export function getOperatorsForProperty(property: QueryProperty): QueryFilterOperator[] {
  const supported = new Set(property.capabilities.operators)
  return filterOperatorOrder.filter((operator) =>
    supported.has(operator === "missing" ? "exists" : operator)
  )
}

export function operatorRequiresValue(operator: QueryFilterOperator): boolean {
  return operator !== "exists" && operator !== "missing"
}

export function parseValueForSchema(
  schema: unknown,
  rawValue: string
): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = rawValue.trim()
  if (trimmed === "null") return { ok: true, value: null }

  const values = enumValues(schema)
  if (values) {
    const selected = values.find((value) => String(value) === trimmed)
    if (selected !== undefined) return { ok: true, value: selected }
    return { ok: false, error: "Choose one of the allowed values." }
  }

  if (isBooleanSchema(schema)) {
    if (trimmed === "true") return { ok: true, value: true }
    if (trimmed === "false") return { ok: true, value: false }
    return { ok: false, error: "Use true or false." }
  }

  if (isDecimalSchema(schema)) {
    try {
      return { ok: true, value: normalizeDecimalValue(trimmed) }
    } catch {
      return { ok: false, error: "Use an exact decimal value." }
    }
  }

  if (isNumberSchema(schema)) {
    const parsed = Number(trimmed)
    if (Number.isFinite(parsed)) return { ok: true, value: parsed }
    return { ok: false, error: "Use a numeric value." }
  }

  if (isGroupSchema(schema)) return { ok: true, value: { type: "group", id: trimmed } }

  if (isRecord(schema) && schema.type === "array") {
    return parseValueForSchema(arrayItemSchema(schema), rawValue)
  }

  return { ok: true, value: rawValue }
}

function filterToPredicate(filter: QueryFilter): ObjectQueryPredicate {
  if (filter.operator === "exists" || filter.operator === "missing") {
    return {
      op: "exists",
      propertyId: filter.propertyId,
      value: filter.operator === "exists",
    }
  }

  if (filter.operator === "contains") {
    return { op: "contains", propertyId: filter.propertyId, value: filter.value }
  }

  return {
    op: filter.operator,
    propertyId: filter.propertyId,
    value: filter.value,
  }
}

export function buildObjectQuery(input: {
  objectTypeId: string
  text: string
  textSearchEnabled: boolean
  filters: readonly QueryFilter[]
  matchMode: QueryMatchMode
  sort: QuerySort | null
}): ObjectQuery {
  let query: ObjectQuery = { kind: "start", objectTypeId: input.objectTypeId }
  const text = input.text.trim()

  if (text && input.textSearchEnabled) {
    query = { kind: "text", input: query, query: text }
  }

  if (input.filters.length > 0) {
    const predicates = input.filters.map(filterToPredicate)
    const predicate: ObjectQueryPredicate =
      predicates.length === 1
        ? predicates[0]
        : { op: input.matchMode === "all" ? "and" : "or", items: predicates }
    query = { kind: "filter", input: query, predicate }
  }

  if (input.sort) {
    query = {
      kind: "sort",
      input: query,
      fields: [
        {
          kind: "property",
          propertyId: input.sort.propertyId,
          direction: input.sort.direction,
        },
      ],
    }
  }

  return query
}

export function getObjectQueryError(error: unknown): ObjectQueryError {
  if (error instanceof ObjectQueryError) return error
  if (isRecord(error) && typeof error.error === "string") {
    const issues = Array.isArray(error.issues) ? (error.issues as ObjectQueryIssue[]) : []
    return new ObjectQueryError(error.error, issues)
  }
  if (error instanceof Error) return new ObjectQueryError(error.message)
  return new ObjectQueryError("Object query failed")
}

export async function executeObjectQuery(
  query: ObjectQuery,
  objectType: QueryObjectType
): Promise<ObjectQueryPage> {
  const { data, error } = await queryObjects({
    body: { query, includeTotal: true },
    responseStyle: "fields",
    throwOnError: false,
  })
  if (error || !data) throw getObjectQueryError(error)

  return {
    objects: data.objects.map((object) => toObjectSummary(object, objectType)),
    hasMore: data.hasMore,
    nextPageToken: data.nextPageToken,
    total: data.total,
    plan: data.plan,
  }
}

export async function executeObjectFacets(
  query: ObjectQuery,
  facets: readonly { propertyId: string; limit: number }[]
): Promise<ObjectQueryFacetResult[]> {
  const { data, error } = await facetObjects({
    body: { query, facets: [...facets] },
    responseStyle: "fields",
    throwOnError: false,
  })
  if (error || !data) throw getObjectQueryError(error)
  return data.facets
}

export function describeFilter(
  filter: QueryFilter,
  properties: ReadonlyMap<string, QueryProperty>,
  valueLabel: (value: unknown) => string = formatValue
): string {
  const property = properties.get(filter.propertyId)
  const propertyLabel = property ? getPropertyLabel(property) : filter.propertyId
  const operatorLabel = operatorLabels[filter.operator]
  if (!operatorRequiresValue(filter.operator)) return `${propertyLabel} ${operatorLabel}`
  return `${propertyLabel} ${operatorLabel} ${valueLabel(filter.value)}`
}

export function getQuickFilterValues(
  property: QueryProperty,
  schema: unknown,
  facetResults: readonly ObjectQueryFacetResult[],
  groups: readonly ProjectGroup[] = []
): QuickFilterValue[] {
  const buckets = facetResults.find((facet) => facet.propertyId === property.id)?.buckets ?? []
  const countForValue = (value: unknown) =>
    buckets.find((bucket) => sameValue(bucket.value, value))?.count

  const values = enumValues(schema)
  if (values) {
    return values.map((value) => ({
      value,
      label: formatValue(value),
      count: countForValue(value),
    }))
  }

  if (isBooleanSchema(schema)) {
    return [true, false].map((value) => ({
      value,
      label: value ? "True" : "False",
      count: countForValue(value),
    }))
  }

  if (isGroupSchema(schema)) {
    const defined = new Set(groups.map((group) => group.id))
    // A group the code removed, which objects still name: this filter is how to find them.
    const removed = buckets.flatMap((bucket) => {
      const id = groupRefId(bucket.value)
      return id === null || defined.has(id) ? [] : [{ id }]
    })

    return [...groups, ...removed].map((group) => {
      const value = { type: "group", id: group.id }
      return { value, label: projectGroupLabel(group), count: countForValue(value) }
    })
  }

  return buckets
    .filter(
      (bucket) =>
        bucket.value === null ||
        typeof bucket.value === "string" ||
        typeof bucket.value === "number" ||
        typeof bucket.value === "boolean"
    )
    .slice(0, 8)
    .map((bucket) => ({
      value: bucket.value,
      label: formatValue(bucket.value),
      count: bucket.count,
    }))
}

export function filterHasValue(
  filters: readonly QueryFilter[],
  propertyId: string,
  value: unknown
): boolean {
  return filters.some(
    (filter) =>
      filter.propertyId === propertyId && filter.operator === "eq" && sameValue(filter.value, value)
  )
}

/** Whether two values are the same: a reference, by its fields, whose order a store may change. */
function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (!isRecord(left) || !isRecord(right)) return false

  const fields = Object.keys(left)
  return (
    fields.length === Object.keys(right).length &&
    fields.every((field) => Object.is(left[field], right[field]))
  )
}
