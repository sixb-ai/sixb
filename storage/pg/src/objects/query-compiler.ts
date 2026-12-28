import {
  type ObjectExpansion,
  type ObjectQuery,
  ObjectQueryExecutionError,
  type ObjectQueryPredicate,
  type ObjectQuerySetOperation,
  type ObjectQuerySortField,
  type ObjectQueryTraverse,
  type QueryScalarKind,
} from "@sixb/core"
import {
  hasVectorProfile,
  isVectorProfileQuery,
  linkEndpointObjectTypeIds,
  normalizeVector,
  sortTieDirection,
  vectorSearchCandidateLimit,
} from "@sixb/core/internal/query"
import type { PgSortIndexRead } from "./query-indexes"
import {
  pgVectorIndexExpression,
  type PgVectorIndexKey,
  pgVectorIndexPredicate,
} from "./vector-indexes"

export interface PgObjectQueryPageRow {
  object_type_id: string
  primary_id: string
  properties: unknown
  _cursor_properties?: unknown
}

/** How a vector search ranks: exactly, or along its profile's index. */
export type PgVectorSearchMethod = "exact" | "index"

/** What the reader needs to choose a vector search's method before running it. */
export interface CompiledPgVectorSearch {
  /** Counts the eligible vectors, up to one more than `exactLimit`. */
  count: { sql: string; args: unknown[] }
  /** The most eligible vectors an exact search scores; a search over more reads the index. */
  exactLimit: number
  index: PgVectorIndexKey
  k: number
}

export interface PgAggregateCompileOptions {
  source?: PgObjectQuerySource
  /** How a vector search under the aggregate ranks; see `compilePgObjectQuery`. */
  vectorSearch?: PgVectorSearchMethod
}

export interface CompiledPgObjectQuery {
  traversalProbe?: { sql: string; args: unknown[]; limit: number }
  vectorSearch?: CompiledPgVectorSearch
  sql: string
  args: unknown[]
  totalSql: string
  totalArgs: unknown[]
  order: CompiledOrder
  hasMoreProbe?: CompiledHasMoreProbe
  hasMore(rowCount: number, total?: number): boolean
  trimRows<T>(rows: readonly T[]): readonly T[]
  nextPageToken(rows: readonly PgObjectQueryPageRow[], rowCount: number): string | undefined
}

export interface CompiledPgScalarQuery {
  sql: string
  args: unknown[]
}

export interface CompiledPgFacetQuery {
  sql: string
  args: unknown[]
}

interface CompiledHasMoreProbe {
  sql: string
  args: unknown[]
  hasMore(rowCount: number): boolean
}

interface CompileContext {
  probeLimit: boolean
  startPredicate?: string
  isolateSortOverflow?: boolean
  /** A consuming operator supplies ordering; bounded inputs still keep their own order. */
  unordered?: boolean
  correlatedTraversal?: boolean
  source: PgObjectQuerySource
  vectorSearch?: PgVectorSearchMethod
}

interface CompiledPredicate {
  sql: string
  args: unknown[]
}

interface CompiledAggregateSource {
  sql: string
  args: unknown[]
}

interface CompiledOrder {
  sql: string
  args: unknown[]
  fields: readonly CompiledOrderField[]
  propertyColumn: string
}

type CompiledOrderField =
  | {
      kind: "property"
      propertyId: string
      direction: "asc" | "desc"
      scalarKind?: QueryScalarKind
    }
  | {
      kind: "column"
      column: "object_type_id" | "primary_id" | "_vector_score"
      binary?: boolean
      direction: "asc" | "desc"
    }

interface EncodedPageToken {
  version: 1
  order: readonly string[]
  values: readonly EncodedCursorValue[]
}

interface EncodedCursorValue {
  nullish: boolean
  value?: unknown
}

const PAGE_TOKEN_PREFIX = "keyset:"
// Per-parent fanout the core executor bakes into every pushed-down expansion;
// this default only guards a malformed (un-baked) IR and mirrors the core cap.
const DEFAULT_EXPANSION_FANOUT = 1_000

export function compilePgObjectQuery(
  projectId: string,
  query: ObjectQuery,
  options: {
    includeTotal?: boolean
    source?: PgObjectQuerySource
    correlatedTraversal?: boolean
    sortIndex?: PgSortIndexRead
    /**
     * Read the objects the query keeps before ordering them, never along an index that orders
     * them: for a reader who sees few objects of the type, a walk would check nearly all of them.
     */
    unorderedStart?: boolean
    /** How a vector search ranks; the reader chooses from the eligible count. Exact by default. */
    vectorSearch?: PgVectorSearchMethod
  } = {}
): CompiledPgObjectQuery {
  if (hasVectorProfile(query) && !isVectorProfileQuery(query)) {
    throw new ObjectQueryExecutionError(
      "unsupported_vector_composition",
      "Vector search supports one profile with filters, traversals or sets before ranking and limit/project after."
    )
  }
  const source = options.source ?? DEFAULT_OBJECT_QUERY_SOURCE
  let compiled = source.wrapQuery(
    compileObjectQueryInternal(projectId, query, {
      probeLimit: options.includeTotal === false,
      correlatedTraversal: options.correlatedTraversal,
      // The fence that isolates a sort index's overflow rows keeps any index order out of them.
      isolateSortOverflow: options.unorderedStart,
      source,
      vectorSearch: options.vectorSearch,
    })
  )
  if (options.sortIndex) {
    let bounded = query
    const expansions: (readonly ObjectExpansion[])[] = []
    while (bounded.kind === "expand") {
      expansions.unshift(bounded.expansions)
      bounded = bounded.input
    }
    if (bounded.kind === "page" || bounded.kind === "limit") {
      const { bound, nullRank } = options.sortIndex

      // Walked backwards, the index holds the null values first: they are read as a range of
      // their own, so each range is one walk.
      const indexed = nullRank
        ? [`${bound} AND ${nullRank} = 0`, `${bound} AND ${nullRank} = 1`]
        : [bound]

      const branches = [...indexed, `NOT (${bound})`].map((startPredicate, branch) =>
        compileObjectQueryInternal(projectId, bounded, {
          probeLimit: options.includeTotal === false,
          source,
          startPredicate,
          isolateSortOverflow: branch === indexed.length,
          correlatedTraversal: options.correlatedTraversal,
        })
      )
      const limit =
        bounded.kind === "page"
          ? bounded.pageSize + 1
          : bounded.limit + (options.includeTotal === false ? 1 : 0)

      // Links are expanded once, for the page the branches merge into: each further reference
      // to objects costs the planner a few milliseconds over its prepared indexes.
      let rows: CompiledPredicate = {
        sql: `SELECT * FROM (${branches.map((branch) => `(${branch.sql})`).join(" UNION ALL ")}) AS input ORDER BY ${compiled.order.sql} LIMIT ?`,
        args: [...branches.flatMap((branch) => branch.args), ...compiled.order.args, limit],
      }
      for (const expansion of expansions) {
        rows = expandRows({ ...rows, order: compiled.order }, expansion, {
          probeLimit: options.includeTotal === false,
          source,
        })
      }
      // The rows replace the wrapped statement, so they take the source's relations again.
      compiled = { ...compiled, ...source.wrapStatement(rows.sql, rows.args) }
    }
  }
  const traversal = !options.correlatedTraversal && !source.looksUpByHash && boundedTraversal(query)
  const traversalProbe = traversal ? compileTraversalProbe(projectId, traversal, source) : undefined
  return {
    ...compiled,
    ...(traversalProbe ? { traversalProbe } : {}),
    sql: numberPlaceholders(compiled.sql),
    totalSql: numberPlaceholders(compiled.totalSql),
    vectorSearch: compiled.vectorSearch
      ? {
          ...compiled.vectorSearch,
          count: {
            ...compiled.vectorSearch.count,
            sql: numberPlaceholders(compiled.vectorSearch.count.sql),
          },
        }
      : undefined,
    hasMoreProbe: compiled.hasMoreProbe
      ? {
          ...compiled.hasMoreProbe,
          sql: numberPlaceholders(compiled.hasMoreProbe.sql),
        }
      : undefined,
  }
}

/** Physical relations used by the PostgreSQL object-query compiler. */
export interface PgObjectQuerySource {
  readonly objectsTable: string
  readonly linksTable: string
  /**
   * The links a statement reads where it already joins both endpoints through `objectsTable`, or
   * only sizes a traversal, when a link's visibility and contents follow from its endpoints alone.
   * Unset, it reads `linksTable`: a selected scope reaches links by path and redacts their
   * properties.
   */
  readonly linksBetweenVisibleObjectsTable?: string
  readonly objectPropertyPermissionsTable?: string
  /**
   * Whether traversals and set operations look objects up in hashes built once. The relations of a
   * selected scope have no statistics, so PostgreSQL expects one row of each and joins them in
   * nested loops: 300 linked objects compared 13 million rows. Stored tables have indexes instead.
   */
  readonly looksUpByHash?: boolean
  /**
   * Where to read one concrete type's objects, when the source can say it more precisely than
   * `objectsTable`: a table and that type's own filter over its `properties`. A statement that
   * reads a single type then holds the filter as a top-level condition, which an index can serve.
   */
  objectsOfType?(objectTypeId: string): PgTypedObjects
  /** Wrap a terminal SELECT without its own WITH clause; the selected source owns the only WITH. */
  wrapStatement(
    sql: string,
    args?: readonly unknown[]
  ): {
    readonly sql: string
    readonly args: unknown[]
  }
  wrapQuery(query: CompiledPgObjectQuery): CompiledPgObjectQuery
}

export interface PgTypedObjects {
  readonly table: string
  readonly filter?: { readonly sql: string; readonly args: readonly unknown[] }
}

/** The links a statement reads once it joins both of their endpoints through `objectsTable`. */
function linksBetweenVisibleObjects(source: PgObjectQuerySource): string {
  return source.linksBetweenVisibleObjectsTable ?? source.linksTable
}

/** The table and `AND ...` filter a statement reads one type's objects with. */
export function pgObjectsOfType(
  source: PgObjectQuerySource,
  objectTypeId: string
): { table: string; filter: string; args: readonly unknown[] } {
  const typed = source.objectsOfType?.(objectTypeId)
  if (!typed) return { table: source.objectsTable, filter: "", args: [] }

  return {
    table: typed.table,
    filter: typed.filter ? `AND (${typed.filter.sql})` : "",
    args: typed.filter?.args ?? [],
  }
}

/** Prefix an optional query source, then assign PostgreSQL positional placeholders. */
export function compilePgObjectStatement(
  sql: string,
  args: readonly unknown[] = [],
  source?: PgObjectQuerySource
): CompiledPgScalarQuery {
  return numberCompiledQuery((source ?? DEFAULT_OBJECT_QUERY_SOURCE).wrapStatement(sql, args))
}

export const DEFAULT_OBJECT_QUERY_SOURCE: PgObjectQuerySource = {
  objectsTable: "objects",
  linksTable: "links",
  wrapStatement: (sql, args = []) => ({ sql, args: [...args] }),
  wrapQuery: (query) => query,
}

function exactContext(ctx: CompileContext): CompileContext {
  return ctx.probeLimit ? { ...ctx, probeLimit: false } : ctx
}

export function compilePgObjectCountQuery(
  projectId: string,
  query: ObjectQuery,
  options: PgAggregateCompileOptions = {}
): CompiledPgScalarQuery {
  const querySource = options.source ?? DEFAULT_OBJECT_QUERY_SOURCE
  const source = compileAggregateSource(projectId, query, querySource, options.vectorSearch)
  return numberCompiledQuery(
    querySource.wrapStatement(
      `
      SELECT COUNT(*)::bigint AS count
      FROM (${source.sql}) AS input
    `,
      source.args
    )
  )
}

export function compilePgObjectExistsQuery(
  projectId: string,
  query: ObjectQuery,
  options: PgAggregateCompileOptions = {}
): CompiledPgScalarQuery {
  const querySource = options.source ?? DEFAULT_OBJECT_QUERY_SOURCE
  const source = compileAggregateSource(projectId, query, querySource, options.vectorSearch)
  return numberCompiledQuery(
    querySource.wrapStatement(
      `
      SELECT 1
      FROM (${source.sql}) AS input
      LIMIT 1
    `,
      source.args
    )
  )
}

export function compilePgObjectFacetQuery(
  projectId: string,
  query: ObjectQuery,
  propertyId: string,
  limit: number,
  options: PgAggregateCompileOptions = {}
): CompiledPgFacetQuery {
  const querySource = options.source ?? DEFAULT_OBJECT_QUERY_SOURCE
  const source = compileAggregateSource(projectId, query, querySource, options.vectorSearch)
  return numberCompiledQuery(
    querySource.wrapStatement(
      `
      SELECT facet.value_type, facet.value_text, COUNT(*)::bigint AS count
      FROM (
        SELECT
          jsonb_typeof(input.properties -> (?::text)) AS value_type,
          input.properties ->> (?::text) AS value_text
        FROM (${source.sql}) AS input
        WHERE jsonb_exists(input.properties, ?::text)
      ) AS facet
      GROUP BY facet.value_type, facet.value_text
      ORDER BY count DESC, facet.value_text ASC
      LIMIT ?
    `,
      [propertyId, propertyId, ...source.args, propertyId, limit]
    )
  )
}

/** A single aggregate computes every facet and its exact total under one SQL snapshot. */
export function compilePgObjectFacetsQuery(
  projectId: string,
  query: ObjectQuery,
  facets: readonly { propertyId: string; limit: number }[],
  options: PgAggregateCompileOptions = {}
): CompiledPgFacetQuery {
  const querySource = options.source ?? DEFAULT_OBJECT_QUERY_SOURCE
  const source = compileAggregateSource(projectId, query, querySource, options.vectorSearch)
  return compilePgFacetSummary(
    numberCompiledQuery(querySource.wrapStatement(source.sql, source.args)),
    facets
  )
}

/** Input is a numbered statement returning properties; compact read paths can supply it too. */
export function compilePgFacetSummary(
  source: CompiledPgFacetQuery,
  facets: readonly { propertyId: string; limit: number }[],
  nativeValues = false
): CompiledPgFacetQuery {
  const args = [...source.args]
  const bind = (value: unknown) => {
    args.push(value)
    return `$${args.length}`
  }
  const fields = facets.map((facet, i) => {
    if (nativeValues) return `f${i}_type, f${i}_value`
    const property = bind(facet.propertyId)
    // Group JSONB before rendering: text would split equal numeric values such as 1.0 / 1.00.
    return `jsonb_typeof(input.properties -> ${property}::text) AS f${i}_type, input.properties -> ${property}::text AS f${i}_value`
  })
  if (!fields.length)
    return {
      sql: `SELECT -1 AS facet_index, NULL::text AS value_type, NULL::text AS value_text, count(*) AS count FROM (${source.sql}) AS input`,
      args,
    }
  const columns = facets.map((_, i) => `f${i}_type, f${i}_value`)
  const groups = facets.map((_, i) => `WHEN GROUPING(f${i}_type) = 0 THEN ${i}`).join(" ")
  const buckets = facets.map(
    (facet, i) =>
      `(SELECT ${i} AS facet_index, f${i}_type AS value_type, ${nativeValues ? `f${i}_value` : `(f${i}_value #>> '{}')`} AS value_text, count FROM _sixb_facet_groups WHERE facet_index = ${i} AND f${i}_type IS NOT NULL ORDER BY count DESC, value_text ASC LIMIT ${bind(facet.limit)})`
  )
  return {
    sql: `WITH _sixb_facet_groups AS MATERIALIZED (
      SELECT CASE ${groups} ELSE -1 END AS facet_index, ${columns.join(", ")}, count(*) AS count
      FROM (SELECT ${fields.join(", ")} FROM (${source.sql}) AS input) AS _sixb_values
      GROUP BY GROUPING SETS ((), ${columns.map((column) => `(${column})`).join(", ")})
    )
    SELECT -1 AS facet_index, NULL::text AS value_type, NULL::text AS value_text, count FROM _sixb_facet_groups WHERE facet_index = -1
    UNION ALL ${buckets.join(" UNION ALL ")}`,
    args,
  }
}

function compileObjectQueryInternal(
  projectId: string,
  query: ObjectQuery,
  ctx: CompileContext
): CompiledPgObjectQuery {
  switch (query.kind) {
    case "rerank":
      throw new ObjectQueryExecutionError(
        "reranking_requires_runtime",
        "Reranking must execute in the model runtime, not storage."
      )
    case "start":
      return compileStart(projectId, query, ctx)
    case "refs":
      return compileRefs(projectId, query, ctx)
    case "filter":
      return compileFilter(projectId, query.input, query.predicate, ctx)
    case "sort":
      return compileSort(projectId, query.input, query.fields, ctx)
    case "limit":
      return compileLimit(projectId, query.input, query.limit, ctx)
    case "page":
      return compilePage(projectId, query.input, query.pageSize, query.pageToken, ctx)
    case "traverse":
      return compileTraversal(projectId, query, ctx)
    case "set":
      return compileSet(projectId, query.op, query.inputs, ctx)
    case "project":
      return compileProject(projectId, query.input, query.properties, ctx)
    case "text":
      return compileText(
        projectId,
        query.input,
        query.query,
        query.fields,
        query.fieldsByObjectType,
        ctx
      )
    case "expand":
      return compileExpand(projectId, query.input, query.expansions, ctx)
    case "vector":
      return compileVector(projectId, query, ctx)
  }
}

function compileVector(
  projectId: string,
  query: Extract<ObjectQuery, { kind: "vector" }>,
  ctx: CompileContext
): CompiledPgObjectQuery {
  if (
    typeof query.vector === "string" ||
    !isVectorProfileQuery(query) ||
    !query.configuration ||
    !Number.isSafeInteger(query.k) ||
    query.k < 1 ||
    query.k > 1000 ||
    query.vector.length < 1 ||
    query.vector.length > 16000
  ) {
    throw new ObjectQueryExecutionError(
      "invalid_vector_query",
      "A validated named vector profile is required."
    )
  }
  // Ranking orders the candidates, so they are read in no order of their own. Along the index,
  // that lets PostgreSQL look up each nearest vector's object as it reaches it.
  const input = compileObjectQueryInternal(projectId, query.input, {
    ...exactContext(ctx),
    unordered: true,
  })
  const permissions = ctx.source.objectPropertyPermissionsTable
  const permissionJoin = permissions
    ? `JOIN (
      SELECT project_id, object_type_id, primary_id, array_agg(property_id) AS property_ids
      FROM ${permissions}
      GROUP BY project_id, object_type_id, primary_id
    ) AS vector_permissions ON vector_permissions.project_id = vectors.project_id
      AND vector_permissions.object_type_id = vectors.object_type_id
      AND vector_permissions.primary_id = vectors.primary_id`
    : ""
  const authorized = permissions ? `AND vectors.source <@ vector_permissions.property_ids` : ""
  // The configuration fixes the dimensions, so counting candidates never reads an embedding.
  const index = { projectId, profile: query.profile!, configuration: query.configuration }
  const candidates = `FROM (${input.sql}) AS input
    JOIN object_vectors AS vectors ON vectors.project_id = input.project_id
      AND vectors.object_type_id = input.object_type_id AND vectors.primary_id = input.primary_id
    ${permissionJoin}
    WHERE ${pgVectorIndexPredicate(index, "vectors")} ${authorized}`
  const exactLimit = vectorSearchCandidateLimit(query.vector.length)
  const values = normalizeVector(query.vector, query.vector.length)
  const vector = JSON.stringify(values)
  const order = compileOrder([
    { kind: "column", column: "_vector_score", direction: "desc" },
    ...identityOrderFields().map((field) => ({ ...field, binary: true })),
  ])

  // Every result is scored at full precision, whichever way it was found.
  const scored = `SELECT input.*, 1 - (vectors.embedding::public.vector OPERATOR(public.<=>) ?::public.vector) AS _vector_score
    ${candidates}`
  // Along the index the k nearest come in about the right order; ranking puts them in exactly.
  const nearest =
    ctx.vectorSearch === "index"
      ? {
          sql: `${scored}
    ORDER BY ${pgVectorIndexExpression(values.length, "vectors")} OPERATOR(public.<=>) ?::public.halfvec(${values.length})
    LIMIT ?`,
          args: [vector, ...input.args, vector, query.k],
        }
      : { sql: scored, args: [vector, ...input.args] }

  return {
    sql: `SELECT * FROM (${nearest.sql}) AS ranked ORDER BY ${order.sql} LIMIT ?`,
    args: [...nearest.args, query.k],
    // Top-k cardinality depends on eligibility, not distances or ranking.
    totalSql: `SELECT COUNT(*)::bigint AS total FROM (SELECT 1 ${candidates} LIMIT ?) AS eligible`,
    totalArgs: [...input.args, query.k],
    order,
    vectorSearch: {
      count: {
        sql: `SELECT COUNT(*)::bigint AS total FROM (SELECT 1 ${candidates} LIMIT ?) AS candidates`,
        args: [...input.args, exactLimit + 1],
      },
      exactLimit,
      index,
      k: query.k,
    },
    hasMore: () => false,
    trimRows: identityRows,
    nextPageToken: () => undefined,
  }
}

function compileStart(
  projectId: string,
  query: Extract<ObjectQuery, { kind: "start" }>,
  ctx: CompileContext
): CompiledPgObjectQuery {
  if (query.includeSubtypes === true) {
    throw new Error("[SixbPg] PostgreSQL object storage does not support start.includeSubtypes")
  }

  const order = compileOrder(identityOrderFields())
  const objects = pgObjectsOfType(ctx.source, query.objectTypeId)
  const sql = `
    SELECT *
    FROM ${objects.table}
    WHERE project_id = ? AND object_type_id = ? ${objects.filter}
    ${ctx.startPredicate ? `AND (${ctx.startPredicate})` : ""}
    ${ctx.unordered ? "" : `ORDER BY ${order.sql}`}
    ${ctx.isolateSortOverflow ? "OFFSET 0" : ""}
  `

  return {
    sql,
    args: [projectId, query.objectTypeId, ...objects.args, ...(ctx.unordered ? [] : order.args)],
    totalSql: `SELECT COUNT(*)::bigint AS total FROM ${objects.table} WHERE project_id = ? AND object_type_id = ? ${objects.filter}`,
    totalArgs: [projectId, query.objectTypeId, ...objects.args],
    order,
    hasMore: () => false,
    trimRows: identityRows,
    nextPageToken: () => undefined,
  }
}

function compileRefs(
  projectId: string,
  query: Extract<ObjectQuery, { kind: "refs" }>,
  ctx: CompileContext
): CompiledPgObjectQuery {
  if (query.refs.length === 0) {
    throw new Error("[SixbPg] PostgreSQL object storage requires at least one ref")
  }

  // Keep a concrete type visible to PostgreSQL even when identities arrive as JSON.
  // Relationship joins can then use partial incoming-link indexes for that type.
  const objectTypeId = query.refs[0]!.objectTypeId
  const uniformType = query.refs.every((ref) => ref.objectTypeId === objectTypeId)
  const typePredicate = uniformType ? "AND selected.object_type_id = ?" : ""
  const typeArgs = uniformType ? [objectTypeId] : []

  const order = compileOrder(identityOrderFields())
  const selectedOrder = compileOrder(identityOrderFields(), "selected")
  const refsJson = JSON.stringify(query.refs)
  const requested = `
    SELECT DISTINCT
      ref.value ->> 'objectTypeId' AS object_type_id,
      ref.value ->> 'primaryId' AS primary_id
    FROM jsonb_array_elements(?::text::jsonb) AS ref(value)
  `
  const sql = `
    SELECT selected.*
    FROM (${requested}) AS requested
    JOIN ${ctx.source.objectsTable} AS selected
      ON selected.project_id = ?
     AND selected.object_type_id = requested.object_type_id
     AND selected.primary_id = requested.primary_id
    ${typePredicate}
    ${ctx.unordered ? "" : `ORDER BY ${selectedOrder.sql}`}
  `

  return {
    sql,
    args: [refsJson, projectId, ...typeArgs, ...(ctx.unordered ? [] : selectedOrder.args)],
    totalSql: `
      SELECT COUNT(*)::bigint AS total
      FROM (${requested}) AS requested
      JOIN ${ctx.source.objectsTable} AS selected
        ON selected.project_id = ?
       AND selected.object_type_id = requested.object_type_id
       AND selected.primary_id = requested.primary_id
    ${typePredicate}
    `,
    totalArgs: [refsJson, projectId, ...typeArgs],
    order,
    hasMore: () => false,
    trimRows: identityRows,
    nextPageToken: () => undefined,
  }
}

function compileFilter(
  projectId: string,
  inputQuery: ObjectQuery,
  predicateNode: ObjectQueryPredicate,
  ctx: CompileContext
): CompiledPgObjectQuery {
  return compileWhere(projectId, inputQuery, compilePredicate(predicateNode), ctx)
}

function compileWhere(
  projectId: string,
  inputQuery: ObjectQuery,
  predicate: CompiledPredicate,
  ctx: CompileContext
): CompiledPgObjectQuery {
  const input = compileObjectQueryInternal(projectId, inputQuery, {
    ...exactContext(ctx),
    unordered: true,
  })
  const sql = `
    SELECT *
    FROM (${input.sql}) AS input
    WHERE ${predicate.sql}
    ${ctx.unordered ? "" : `ORDER BY ${input.order.sql}`}
  `

  return {
    sql,
    args: [...input.args, ...predicate.args, ...(ctx.unordered ? [] : input.order.args)],
    totalSql: `
      SELECT COUNT(*)::bigint AS total
      FROM (${input.sql}) AS input
      WHERE ${predicate.sql}
    `,
    totalArgs: [...input.args, ...predicate.args],
    vectorSearch: input.vectorSearch,
    order: input.order,
    hasMore: () => false,
    trimRows: identityRows,
    nextPageToken: () => undefined,
  }
}

function compileText(
  projectId: string,
  inputQuery: ObjectQuery,
  query: string,
  fields: readonly string[] | undefined,
  fieldsByObjectType: Readonly<Record<string, readonly string[]>> | undefined,
  ctx: CompileContext
): CompiledPgObjectQuery {
  return compileWhere(
    projectId,
    inputQuery,
    compileTextSearchPredicate(query, fields, fieldsByObjectType),
    ctx
  )
}

function compileSort(
  projectId: string,
  inputQuery: ObjectQuery,
  fields: readonly ObjectQuerySortField[],
  ctx: CompileContext
): CompiledPgObjectQuery {
  const input = compileObjectQueryInternal(projectId, inputQuery, {
    ...exactContext(ctx),
    unordered: true,
  })
  const probeInput =
    ctx.probeLimit && needsLimitProbe(inputQuery)
      ? compileObjectQueryInternal(projectId, inputQuery, ctx)
      : undefined
  const order = compileOrder(sortOrderFields(fields))

  return {
    sql: `
      SELECT
        input.project_id,
        input.object_type_id,
        input.primary_id,
        input.properties,
        input.created_at,
        input.updated_at,
        input.version,
        input.last_commit_id${input.vectorSearch ? ", input._vector_score" : ""}
      FROM (${input.sql}) AS input
      ${ctx.unordered ? "" : `ORDER BY ${order.sql}`}
    `,
    args: [...input.args, ...(ctx.unordered ? [] : order.args)],
    totalSql: input.totalSql,
    totalArgs: input.totalArgs,
    order,
    hasMoreProbe: probeInput ? hasMoreProbeFor(probeInput) : input.hasMoreProbe,
    hasMore: input.hasMore,
    trimRows: input.trimRows,
    nextPageToken: input.nextPageToken,
  }
}

function compileLimit(
  projectId: string,
  inputQuery: ObjectQuery,
  rawLimit: number,
  ctx: CompileContext
): CompiledPgObjectQuery {
  const input = compileObjectQueryInternal(projectId, inputQuery, {
    ...exactContext(ctx),
    unordered: true,
  })
  const limit = Math.max(0, rawLimit)
  const rowLimit = ctx.probeLimit ? limit + 1 : limit

  // A plan bounded for the page must not force correlated probes over the full total.
  const totalInput = ctx.correlatedTraversal
    ? compileAggregateSource(projectId, inputQuery, ctx.source, ctx.vectorSearch)
    : input

  return {
    sql: `
      SELECT *
      FROM (${input.sql}) AS input
      ORDER BY ${input.order.sql}
      LIMIT ?
    `,
    args: [...input.args, ...input.order.args, rowLimit],
    totalSql: `
      SELECT COUNT(*)::bigint AS total
      FROM (${totalInput.sql}) AS input
    `,
    totalArgs: totalInput.args,
    vectorSearch: input.vectorSearch,
    order: input.order,
    hasMore: (rowCount, total) =>
      total === undefined ? ctx.probeLimit && rowCount > limit : limit < total,
    trimRows: ctx.probeLimit ? (rows) => rows.slice(0, limit) : identityRows,
    nextPageToken: () => undefined,
  }
}

function compilePage(
  projectId: string,
  inputQuery: ObjectQuery,
  rawPageSize: number,
  pageToken: string | undefined,
  ctx: CompileContext
): CompiledPgObjectQuery {
  const input = compileObjectQueryInternal(projectId, inputQuery, {
    ...exactContext(ctx),
    unordered: true,
  })
  const pageSize = Math.max(0, rawPageSize)
  const cursor = pageToken ? decodePageToken(pageToken, input.order.fields) : undefined
  const cursorPredicate = cursor
    ? compileKeysetPredicate(input.order.fields, cursor, input.order.propertyColumn)
    : undefined
  const whereSql = cursorPredicate ? `WHERE ${cursorPredicate.sql}` : ""

  const ranges =
    cursor && isIndexPageInput(inputQuery)
      ? compileKeysetRanges(input.order.fields, cursor, input.order.propertyColumn)
      : undefined
  const rangeSql = ranges
    ?.map(
      (range) =>
        `(SELECT * FROM (${input.sql}) AS input WHERE ${range.sql} ORDER BY ${input.order.sql} LIMIT ?)`
    )
    .join(" UNION ALL ")

  // A plan bounded for the page must not force correlated probes over the full total.
  const totalInput = ctx.correlatedTraversal
    ? compileAggregateSource(projectId, inputQuery, ctx.source, ctx.vectorSearch)
    : input

  return {
    sql: rangeSql
      ? `SELECT * FROM (${rangeSql}) AS input ORDER BY ${input.order.sql} LIMIT ?`
      : `
      SELECT *
      FROM (${input.sql}) AS input
      ${whereSql}
      ORDER BY ${input.order.sql}
      LIMIT ?
    `,
    args:
      rangeSql && ranges
        ? [
            ...ranges.flatMap((range) => [
              ...input.args,
              ...range.args,
              ...input.order.args,
              pageSize + 1,
            ]),
            ...input.order.args,
            pageSize + 1,
          ]
        : [...input.args, ...(cursorPredicate?.args ?? []), ...input.order.args, pageSize + 1],
    totalSql: `
      SELECT COUNT(*)::bigint AS total
      FROM (${totalInput.sql}) AS input
    `,
    totalArgs: totalInput.args,
    vectorSearch: input.vectorSearch,
    order: input.order,
    hasMore: (rowCount) => rowCount > pageSize,
    trimRows: (rows) => rows.slice(0, pageSize),
    nextPageToken: (rows, rowCount) => {
      if (rowCount <= pageSize || rows.length === 0) return undefined
      return encodePageToken(rows[rows.length - 1], input.order.fields)
    },
  }
}

function compileTraversal(
  projectId: string,
  traversal: ObjectQueryTraverse,
  ctx: CompileContext
): CompiledPgObjectQuery {
  const input = compileObjectQueryInternal(projectId, traversal.input, {
    ...exactContext(ctx),
    unordered: true,
    startPredicate: undefined,
    isolateSortOverflow: false,
  })
  const relation = compileTraversalRelation(
    projectId,
    input,
    traversal,
    ctx.source,
    ctx.correlatedTraversal,
    ctx.startPredicate
  )
  const order = compileOrder(identityOrderFields())
  return {
    sql: `SELECT selected.* ${relation.sql} ${ctx.unordered ? "" : `ORDER BY ${order.sql}`} ${ctx.isolateSortOverflow ? "OFFSET 0" : ""}`,
    args: [...relation.args, ...(ctx.unordered ? [] : order.args)],
    totalSql: `SELECT COUNT(*)::bigint AS total ${relation.sql}`,
    totalArgs: relation.args,
    order,
    hasMore: () => false,
    trimRows: identityRows,
    nextPageToken: () => undefined,
  }
}

/** A traversal is a set of endpoints. EXISTS avoids sorting/deduplicating full JSON objects. */
function compileTraversalRelation(
  projectId: string,
  input: CompiledAggregateSource,
  traversal: Pick<
    ObjectQueryTraverse,
    "linkId" | "direction" | "sourceObjectTypeId" | "endpointObjectTypeIds"
  >,
  source: PgObjectQuerySource,
  correlated = false,
  endpointPredicate?: string
): CompiledAggregateSource {
  const incoming = traversal.direction === "incoming"
  const parent = incoming ? "target" : "source"
  const endpoint = incoming ? "source" : "target"
  const endpointType = compileEndpointTypes("selected", linkEndpointObjectTypeIds(traversal))

  // `IS TRUE` keeps each IN a lookup in a hash: a bare one becomes a join again.
  if (source.looksUpByHash) {
    return {
      sql: `FROM ${source.objectsTable} AS selected
        WHERE selected.project_id = ?
        ${endpointType.sql}
        ${endpointPredicate ? `AND (${endpointPredicate})` : ""}
        AND ((selected.object_type_id, selected.primary_id) IN (
          SELECT edge.${endpoint}_type_id, edge.${endpoint}_id
          FROM ${source.linksTable} AS edge
          WHERE edge.project_id = ?
            AND edge.link_id = ?
            AND ((edge.${parent}_type_id, edge.${parent}_id) IN (
              SELECT input.object_type_id, input.primary_id FROM (${input.sql}) AS input
            )) IS TRUE
        )) IS TRUE`,
      args: [projectId, ...endpointType.args, projectId, traversal.linkId, ...input.args],
    }
  }

  // The input rows were read through the source and `selected` is too, so both ends of every
  // edge read here are visible.
  return {
    sql: `FROM ${source.objectsTable} AS selected
      WHERE selected.project_id = ?
      ${endpointType.sql}
      ${endpointPredicate ? `AND (${endpointPredicate})` : ""}
      AND EXISTS (
        SELECT 1 FROM (${input.sql}) AS input
        JOIN ${linksBetweenVisibleObjects(source)} AS edge
          ON edge.project_id = input.project_id
          AND edge.${parent}_type_id = input.object_type_id
          AND edge.${parent}_id = input.primary_id
        WHERE edge.project_id = selected.project_id
          AND edge.${endpoint}_type_id = selected.object_type_id
          AND edge.${endpoint}_id = selected.primary_id
          AND edge.link_id = ?
          ${correlated ? "OFFSET 0" : ""}
      )`,
    args: [projectId, ...endpointType.args, ...input.args, traversal.linkId],
  }
}

/** Names the types a link can reach, so PostgreSQL looks only at their rows and their indexes. */
function compileEndpointTypes(
  alias: string,
  objectTypeIds: readonly string[] | undefined
): CompiledPredicate {
  if (!objectTypeIds?.length) return { sql: "", args: [] }

  return objectTypeIds.length === 1
    ? { sql: `AND ${alias}.object_type_id = ?`, args: [objectTypeIds[0]] }
    : {
        sql: `AND ${alias}.object_type_id IN (${objectTypeIds.map(() => "?").join(", ")})`,
        args: [...objectTypeIds],
      }
}

/** Only a bounded page benefits from choosing an ordered, correlated endpoint scan. */
function boundedTraversal(
  query: ObjectQuery,
  bounded = false
): Extract<ObjectQuery, { kind: "traverse" }> | undefined {
  switch (query.kind) {
    case "page":
    case "limit":
      return boundedTraversal(query.input, true)
    case "sort":
    case "filter":
    case "text":
    case "project":
    case "expand":
      return boundedTraversal(query.input, bounded)
    case "traverse":
      return bounded ? query : undefined
    default:
      return undefined
  }
}

function compileTraversalProbe(
  projectId: string,
  traversal: Extract<ObjectQuery, { kind: "traverse" }>,
  source: PgObjectQuerySource
): { sql: string; args: unknown[]; limit: number } {
  const input = compileAggregateSource(projectId, traversal.input, source)
  const parent = traversal.direction === "incoming" ? "target" : "source"
  const limit = 1000

  // The probe only sizes the traversal and returns no row, so it counts every edge the traversal
  // walks from visible inputs, including those its far-end join will then drop.
  const statement = compilePgObjectStatement(
    `SELECT 1 FROM (${input.sql}) AS input
    JOIN ${linksBetweenVisibleObjects(source)} AS edge ON edge.project_id = input.project_id
      AND edge.${parent}_type_id = input.object_type_id AND edge.${parent}_id = input.primary_id
    WHERE edge.link_id = ? ${traversal.direction === "incoming" && traversal.sourceObjectTypeId ? "AND edge.source_type_id = ?" : ""}
    LIMIT ?`,
    [
      ...input.args,
      traversal.linkId,
      ...(traversal.direction === "incoming" && traversal.sourceObjectTypeId
        ? [traversal.sourceObjectTypeId]
        : []),
      limit + 1,
    ],
    source
  )
  return { ...statement, limit }
}

/** Correlation handle for an expansion: the parent row's identity columns. */
interface ExpansionParent {
  project: string
  type: string
  id: string
}

// `expand` attaches linked objects to each result row without changing which
// objects match (unlike `traverse`, which pivots to the targets). Each expansion
// becomes a correlated subquery that hydrates its links into a JSONB value, and
// all expansions are folded into one `_expand` object column the row mapper reads
// back. The input set is otherwise untouched, so pagination/order pass through.
function compileExpand(
  projectId: string,
  inputQuery: ObjectQuery,
  expansions: readonly ObjectExpansion[],
  ctx: CompileContext
): CompiledPgObjectQuery {
  const input = compileObjectQueryInternal(projectId, inputQuery, exactContext(ctx))
  return {
    ...expandRows(input, expansions, ctx),
    totalSql: input.totalSql,
    totalArgs: input.totalArgs,
    vectorSearch: input.vectorSearch,
    order: input.order,
    hasMoreProbe: input.hasMoreProbe,
    hasMore: input.hasMore,
    trimRows: input.trimRows,
    nextPageToken: input.nextPageToken,
  }
}

/** Add the `_expand` column to already selected, ordered rows, keeping their order. */
function expandRows(
  input: { readonly sql: string; readonly args: readonly unknown[]; readonly order: CompiledOrder },
  expansions: readonly ObjectExpansion[],
  ctx: CompileContext
): CompiledPredicate {
  const expand = compileExpansionsObject(
    expansions,
    { project: "input.project_id", type: "input.object_type_id", id: "input.primary_id" },
    "",
    ctx
  )
  const inputOrder = compileOrder(
    input.order.fields,
    "input",
    `input.${input.order.propertyColumn}`
  )
  return {
    sql: `
    SELECT input.*, ${expand.sql} AS _expand
    FROM (${input.sql}) AS input
    ORDER BY ${inputOrder.sql}
  `,
    args: [...expand.args, ...input.args, ...inputOrder.args],
  }
}

// `jsonb_build_object(linkId, value, ...)` over a set of expansions sharing one
// parent. Link ids are user data, so they ride as parameters. Used both for the
// outer `_expand` column and for each child's nested `links`.
function compileExpansionsObject(
  expansions: readonly ObjectExpansion[],
  parent: ExpansionParent,
  pathPrefix: string,
  ctx: CompileContext
): CompiledPredicate {
  const parts: string[] = []
  const args: unknown[] = []
  expansions.forEach((expansion, index) => {
    const path = pathPrefix === "" ? `${index}` : `${pathPrefix}_${index}`
    const value = compileExpansionValue(expansion, parent, path, ctx)
    parts.push("?::text", value.sql)
    args.push(expansion.linkId, ...value.args)
  })
  return { sql: `jsonb_build_object(${parts.join(", ")})`, args }
}

// One expansion's hydrated value. A parent's links are read in the order from
// `compileExpansionOrder` (the expansion's `orderBy` against the target object's
// properties, then an identity tiebreak) and `LIMIT N` keeps the top-N per parent
// in-DB; each retained neighbour becomes a JSONB object; and the value is an
// ordered array ("many", numbered by `row_number()` for `jsonb_agg`) or the first
// neighbour or null ("one"). The cardinality is core-resolved before pushdown.
function compileExpansionValue(
  expansion: ObjectExpansion,
  parent: ExpansionParent,
  path: string,
  ctx: CompileContext
): CompiledPredicate {
  const edge = `edge_${path}`
  const target = `tgt_${path}`
  const ranked = `ranked_${path}`
  const incoming = expansion.direction === "incoming"
  // The hydrated neighbour is the link target (outgoing) or source (incoming);
  // the parent sits on the opposite end, mirroring `compileTraversal`.
  const neighborType = incoming ? `${edge}.source_type_id` : `${edge}.target_type_id`
  const neighborId = incoming ? `${edge}.source_id` : `${edge}.target_id`
  const parentType = incoming ? `${edge}.target_type_id` : `${edge}.source_type_id`
  const parentId = incoming ? `${edge}.target_id` : `${edge}.source_id`

  const child = compileExpansionChildJson(expansion, edge, target, path, ctx)
  const order = compileExpansionOrder(expansion, target, neighborType, neighborId)

  const whereParts = [
    `${edge}.project_id = ${parent.project}`,
    `${parentType} = ${parent.type}`,
    `${parentId} = ${parent.id}`,
    `${edge}.link_id = ?::text`,
  ]
  const endpointType = compileEndpointTypes(target, expansion.endpointObjectTypeIds)
  const whereArgs: unknown[] = [...endpointType.args, expansion.linkId]
  if (incoming && expansion.sourceObjectTypeId !== undefined) {
    whereParts.push(`${edge}.source_type_id = ?::text`)
    whereArgs.push(expansion.sourceObjectTypeId)
  }

  // The parent is a row read through the source and the neighbour is joined from its objects, so
  // both ends of every edge read here are visible.
  const from = `
    FROM ${linksBetweenVisibleObjects(ctx.source)} AS ${edge}
    JOIN ${ctx.source.objectsTable} AS ${target}
      ON ${target}.project_id = ${edge}.project_id
     AND ${target}.object_type_id = ${neighborType}
     AND ${target}.primary_id = ${neighborId}
     ${endpointType.sql}
    WHERE ${whereParts.join(" AND ")}
  `

  // ORDER BY ... LIMIT stops at the kept neighbours, so only they are built as JSONB. Filtering
  // on row_number() would build every neighbour first.
  if (expansion.cardinality === "one") {
    return {
      sql: `(SELECT ${child.sql} ${from} ORDER BY ${order.sql} LIMIT 1)`,
      args: [...child.args, ...whereArgs, ...order.args],
    }
  }

  // The fanout cap is baked into `limit` by the core executor before pushdown.
  const limit = expansion.limit ?? DEFAULT_EXPANSION_FANOUT
  return {
    sql: `COALESCE((SELECT jsonb_agg(${ranked}.elem ORDER BY ${ranked}._ord) FROM (
      SELECT ${child.sql} AS elem, row_number() OVER (ORDER BY ${order.sql}) AS _ord
      ${from}
      ORDER BY ${order.sql}
      LIMIT ?
    ) AS ${ranked}), '[]'::jsonb)`,
    args: [...child.args, ...order.args, ...whereArgs, ...order.args, limit],
  }
}

// Build one hydrated neighbour as an `ExpandedObjectRow`-shaped JSONB object.
// `linkProperties` always rides along (the mapper drops it when empty), and
// nested expansions recurse under `links`, correlated on this neighbour.
function compileExpansionChildJson(
  expansion: ObjectExpansion,
  edge: string,
  target: string,
  path: string,
  ctx: CompileContext
): CompiledPredicate {
  const fields = [
    `'projectId', ${target}.project_id`,
    `'objectTypeId', ${target}.object_type_id`,
    `'primaryId', ${target}.primary_id`,
    `'properties', ${target}.properties`,
    `'createdAt', ${target}.created_at`,
    `'updatedAt', ${target}.updated_at`,
    `'version', ${target}.version`,
    `'lastCommitId', ${target}.last_commit_id`,
    `'linkProperties', ${edge}.properties`,
  ]
  const args: unknown[] = []

  if (expansion.expand && expansion.expand.length > 0) {
    const nested = compileExpansionsObject(
      expansion.expand,
      {
        project: `${target}.project_id`,
        type: `${target}.object_type_id`,
        id: `${target}.primary_id`,
      },
      path,
      ctx
    )
    fields.push(`'links', ${nested.sql}`)
    args.push(...nested.args)
  }

  return { sql: `jsonb_build_object(${fields.join(", ")})`, args }
}

// Order a parent's links the way the fallback's per-parent trim does: each
// property sorts nulls last with the requested direction (against the neighbour's
// JSONB properties), then a deterministic identity tiebreak on the neighbour.
function compileExpansionOrder(
  expansion: ObjectExpansion,
  target: string,
  neighborType: string,
  neighborId: string
): CompiledPredicate {
  const propertyColumn = `${target}.properties`
  const clauses: string[] = []
  const args: unknown[] = []

  for (const field of expansion.orderBy ?? []) {
    // Relevance is a no-op in the fallback comparator; mirror that by skipping it.
    if (field.kind !== "property") continue
    const direction = field.direction === "desc" ? "DESC" : "ASC"
    clauses.push(
      `CASE WHEN ${jsonTypeExpression(propertyColumn)} IS NULL OR ${jsonTypeExpression(propertyColumn)} = 'null' THEN 1 ELSE 0 END ASC`,
      `${orderedValueExpression(field.scalarKind, propertyColumn)} ${direction}`
    )
    args.push(field.propertyId, field.propertyId, field.propertyId)
  }

  const ties = sortTieDirection(expansion.orderBy ?? []).toUpperCase()
  clauses.push(`${neighborType} ${ties}`, `${neighborId} ${ties}`)
  return { sql: clauses.join(", "), args }
}

function compileSet(
  projectId: string,
  op: ObjectQuerySetOperation,
  inputs: readonly ObjectQuery[],
  ctx: CompileContext
): CompiledPgObjectQuery {
  if (inputs.length === 0) {
    const order = compileOrder(identityOrderFields())
    return {
      sql: `
        SELECT *
        FROM ${ctx.source.objectsTable}
        WHERE 1 = 0
        ORDER BY ${order.sql}
      `,
      args: order.args,
      totalSql: "SELECT 0::bigint AS total",
      totalArgs: [],
      order,
      hasMore: () => false,
      trimRows: identityRows,
      nextPageToken: () => undefined,
    }
  }

  const compiledInputs = inputs.map((input) =>
    compileObjectQueryInternal(projectId, input, exactContext(ctx))
  )
  const identities = compileSetIdentities(op, compiledInputs)
  const order = compileOrder(identityOrderFields())
  const selectedOrder = compileOrder(identityOrderFields(), "selected")
  const members = compileSetMembers(projectId, identities, ctx.source)
  const sql = `
    SELECT selected.*
    ${members.sql}
    ORDER BY ${selectedOrder.sql}
  `

  return {
    sql,
    args: [...members.args, ...selectedOrder.args],
    totalSql: `SELECT COUNT(*)::bigint AS total FROM (${identities.sql}) AS ids`,
    totalArgs: identities.args,
    order,
    hasMore: () => false,
    trimRows: identityRows,
    nextPageToken: () => undefined,
  }
}

function compileProject(
  projectId: string,
  inputQuery: ObjectQuery,
  properties: readonly string[] | undefined,
  ctx: CompileContext
): CompiledPgObjectQuery {
  const input = compileObjectQueryInternal(projectId, inputQuery, ctx)
  if (!properties) return input

  const projection = compileProjectionExpression(properties)
  // Only a projection replaces the document, so only it keeps the original for ordering and cursors.
  const original = `input.${input.order.propertyColumn}`
  const inputOrder = compileOrder(input.order.fields, "input", original)
  const outputOrder = compileOrder(input.order.fields, undefined, "_cursor_properties")

  return {
    sql: `
      SELECT
        input.project_id,
        input.object_type_id,
        input.primary_id,
        ${projection.sql} AS properties,
        ${original} AS _cursor_properties,
        input.created_at,
        input.updated_at,
        input.version,
        input.last_commit_id${input.vectorSearch ? ", input._vector_score" : ""}
      FROM (${input.sql}) AS input
      ORDER BY ${inputOrder.sql}
    `,
    args: [...projection.args, ...input.args, ...inputOrder.args],
    totalSql: input.totalSql,
    totalArgs: input.totalArgs,
    vectorSearch: input.vectorSearch,
    order: outputOrder,
    hasMoreProbe: input.hasMoreProbe,
    hasMore: input.hasMore,
    trimRows: input.trimRows,
    nextPageToken: input.nextPageToken,
  }
}

function compileAggregateSource(
  projectId: string,
  query: ObjectQuery,
  source: PgObjectQuerySource,
  vectorSearch?: PgVectorSearchMethod
): CompiledAggregateSource {
  switch (query.kind) {
    case "rerank":
      throw new ObjectQueryExecutionError(
        "reranking_requires_runtime",
        "Reranking must execute in the model runtime, not storage."
      )
    case "start":
      return compileAggregateStart(projectId, query, source)
    case "refs":
      return compileAggregateRefs(projectId, query, source)
    case "filter":
      return compileAggregateWhere(
        projectId,
        query.input,
        compilePredicate(query.predicate),
        source
      )
    case "text": {
      return compileAggregateWhere(
        projectId,
        query.input,
        compileTextSearchPredicate(query.query, query.fields, query.fieldsByObjectType),
        source
      )
    }
    case "traverse":
      return compileAggregateTraversal(projectId, query, source)
    case "set":
      return compileAggregateSet(projectId, query.op, query.inputs, source)
    case "sort":
    case "project":
    // `expand` is output-shaping, like sort/project: aggregates ignore it.
    case "expand":
      return compileAggregateSource(projectId, query.input, source, vectorSearch)
    case "limit":
    case "page":
    case "vector":
      return compileRowQueryAggregateSource(projectId, query, source, vectorSearch)
  }
}

function compileAggregateStart(
  projectId: string,
  query: Extract<ObjectQuery, { kind: "start" }>,
  source: PgObjectQuerySource
): CompiledAggregateSource {
  if (query.includeSubtypes === true) {
    throw new Error("[SixbPg] PostgreSQL object storage does not support start.includeSubtypes")
  }

  const objects = pgObjectsOfType(source, query.objectTypeId)
  return {
    sql: `
      SELECT project_id, object_type_id, primary_id, properties
      FROM ${objects.table}
      WHERE project_id = ? AND object_type_id = ? ${objects.filter}
    `,
    args: [projectId, query.objectTypeId, ...objects.args],
  }
}

function compileAggregateRefs(
  projectId: string,
  query: Extract<ObjectQuery, { kind: "refs" }>,
  source: PgObjectQuerySource
): CompiledAggregateSource {
  if (query.refs.length === 0) {
    throw new Error("[SixbPg] PostgreSQL object storage requires at least one ref")
  }

  // Keep a concrete type visible to PostgreSQL even when identities arrive as JSON.
  // Relationship joins can then use partial incoming-link indexes for that type.
  const objectTypeId = query.refs[0]!.objectTypeId
  const uniformType = query.refs.every((ref) => ref.objectTypeId === objectTypeId)
  const typePredicate = uniformType ? "AND selected.object_type_id = ?" : ""
  const typeArgs = uniformType ? [objectTypeId] : []

  return {
    sql: `
      SELECT selected.project_id, selected.object_type_id, selected.primary_id, selected.properties
      FROM (
        SELECT DISTINCT
          ref.value ->> 'objectTypeId' AS object_type_id,
          ref.value ->> 'primaryId' AS primary_id
        FROM jsonb_array_elements(?::text::jsonb) AS ref(value)
      ) AS requested
      JOIN ${source.objectsTable} AS selected
        ON selected.project_id = ?
       AND selected.object_type_id = requested.object_type_id
       AND selected.primary_id = requested.primary_id
    ${typePredicate}
    `,
    args: [JSON.stringify(query.refs), projectId, ...typeArgs],
  }
}

function compileAggregateWhere(
  projectId: string,
  inputQuery: ObjectQuery,
  predicate: CompiledPredicate,
  source: PgObjectQuerySource
): CompiledAggregateSource {
  const input = compileAggregateSource(projectId, inputQuery, source)
  return {
    sql: `
      SELECT input.project_id, input.object_type_id, input.primary_id, input.properties
      FROM (${input.sql}) AS input
      WHERE ${predicate.sql}
    `,
    args: [...input.args, ...predicate.args],
  }
}

function compileAggregateTraversal(
  projectId: string,
  traversal: ObjectQueryTraverse,
  source: PgObjectQuerySource
): CompiledAggregateSource {
  const { linkId, direction } = traversal
  const input = compileAggregateSource(projectId, traversal.input, source)
  const endpoints = linkEndpointObjectTypeIds(traversal)
  const sourceObjectTypeId = endpoints?.length === 1 ? endpoints[0] : undefined
  if (!source.looksUpByHash && direction === "incoming" && sourceObjectTypeId !== undefined) {
    // Deduplicate endpoint identities before fetching objects. Bounded arrays let PostgreSQL
    // visit primary keys in groups instead of doing one random B-tree descent per edge.
    // Each array contains at most 1024 IDs; larger traversals can spill their sort/group work.
    // Both ends of each edge are visible: the input was read through the source, and the sources
    // are joined from its objects.
    return {
      sql: `SELECT selected.project_id, selected.object_type_id, selected.primary_id, selected.properties
        FROM (
          SELECT array_agg(primary_id) AS ids FROM (
            SELECT primary_id, (row_number() OVER (ORDER BY primary_id) - 1) / 1024 AS batch
            FROM (
              SELECT DISTINCT edge.source_id AS primary_id
              FROM (${input.sql}) AS input
              JOIN ${linksBetweenVisibleObjects(source)} AS edge ON edge.project_id = input.project_id
                AND edge.target_type_id = input.object_type_id AND edge.target_id = input.primary_id
              WHERE edge.link_id = ? AND edge.source_type_id = ?
            ) AS endpoints
          ) AS numbered GROUP BY batch
        ) AS batches
        JOIN ${source.objectsTable} AS selected ON selected.project_id = ?
          AND selected.object_type_id = ? AND selected.primary_id = ANY(batches.ids)`,
      args: [...input.args, linkId, sourceObjectTypeId, projectId, sourceObjectTypeId],
    }
  }
  const relation = compileTraversalRelation(projectId, input, traversal, source)
  return {
    sql: `SELECT selected.project_id, selected.object_type_id, selected.primary_id, selected.properties ${relation.sql}`,
    args: relation.args,
  }
}

function compileAggregateSet(
  projectId: string,
  op: ObjectQuerySetOperation,
  inputs: readonly ObjectQuery[],
  source: PgObjectQuerySource
): CompiledAggregateSource {
  if (inputs.length === 0) {
    return {
      sql: `
        SELECT project_id, object_type_id, primary_id, properties
        FROM ${source.objectsTable}
        WHERE 1 = 0
      `,
      args: [],
    }
  }

  const compiledInputs = inputs.map((input) => compileAggregateSource(projectId, input, source))
  const members = compileSetMembers(projectId, compileSetIdentities(op, compiledInputs), source)
  return {
    sql: `
      SELECT selected.project_id, selected.object_type_id, selected.primary_id, selected.properties
      ${members.sql}
    `,
    args: members.args,
  }
}

function compileRowQueryAggregateSource(
  projectId: string,
  query: ObjectQuery,
  source: PgObjectQuerySource,
  vectorSearch?: PgVectorSearchMethod
): CompiledAggregateSource {
  const rowQuery = compileObjectQueryInternal(projectId, query, {
    probeLimit: false,
    source,
    vectorSearch,
  })
  return {
    sql: `
      SELECT input.project_id, input.object_type_id, input.primary_id, input.properties
      FROM (${rowQuery.sql}) AS input
    `,
    args: rowQuery.args,
  }
}

function needsLimitProbe(query: ObjectQuery): boolean {
  switch (query.kind) {
    case "limit":
      return true
    case "project":
    case "sort":
      return needsLimitProbe(query.input)
    default:
      return false
  }
}

function hasMoreProbeFor(compiled: CompiledPgObjectQuery): CompiledHasMoreProbe {
  return (
    compiled.hasMoreProbe ?? {
      sql: compiled.sql,
      args: compiled.args,
      hasMore: (rowCount) => compiled.hasMore(rowCount, undefined),
    }
  )
}

function compileSetIdentities(
  op: ObjectQuerySetOperation,
  inputs: readonly { sql: string; args: readonly unknown[] }[]
): CompiledPredicate {
  const operator = op === "union" ? "UNION" : op === "intersect" ? "INTERSECT" : "EXCEPT"
  const identitySqls = inputs.map(
    (input) => `SELECT object_type_id, primary_id FROM (${input.sql}) AS input`
  )

  return {
    sql: identitySqls.join(` ${operator} `),
    args: inputs.flatMap((input) => input.args),
  }
}

/** The objects a set operation keeps, as `selected`. Its identities hold each object once. */
function compileSetMembers(
  projectId: string,
  identities: CompiledPredicate,
  source: PgObjectQuerySource
): CompiledPredicate {
  if (source.looksUpByHash) {
    return {
      sql: `
        FROM ${source.objectsTable} AS selected
        WHERE selected.project_id = ?
          AND ((selected.object_type_id, selected.primary_id) IN (${identities.sql})) IS TRUE
      `,
      args: [projectId, ...identities.args],
    }
  }

  return {
    sql: `
      FROM (${identities.sql}) AS ids
      JOIN ${source.objectsTable} AS selected
        ON selected.project_id = ?
       AND selected.object_type_id = ids.object_type_id
       AND selected.primary_id = ids.primary_id
    `,
    args: [...identities.args, projectId],
  }
}

function compileProjectionExpression(properties: readonly string[]): CompiledPredicate {
  if (properties.length === 0) return { sql: "'{}'::jsonb", args: [] }

  return {
    sql: `
      COALESCE(
        (
          SELECT jsonb_object_agg(projected.key, projected.value)
          FROM jsonb_each(input.properties) AS projected(key, value)
          WHERE projected.key IN (${properties.map(() => "?::text").join(", ")})
        ),
        '{}'::jsonb
      )
    `,
    args: [...properties],
  }
}

/** Compile a predicate over the unqualified `properties` column of the relation it filters. */
export function compilePredicate(predicate: ObjectQueryPredicate): CompiledPredicate {
  switch (predicate.op) {
    case "and":
    case "or": {
      const items = predicate.items.map(compilePredicate)
      const joiner = predicate.op === "and" ? " AND " : " OR "
      return {
        sql: `(${items.map((item) => item.sql).join(joiner)})`,
        args: items.flatMap((item) => item.args),
      }
    }
    case "not": {
      const item = compilePredicate(predicate.item)
      return negatePredicate(item)
    }
    case "constant":
      return { sql: predicate.value ? "true" : "false", args: [] }
    case "eq":
      return predicate.scalarKind === "decimal"
        ? compileDecimalEqualityPredicate(predicate.propertyId, "eq", predicate.value)
        : compileEqualityPredicate(
            predicate.propertyId,
            "eq",
            predicate.value,
            predicate.scalarKind
          )
    case "neq":
      return predicate.scalarKind === "decimal"
        ? compileDecimalEqualityPredicate(predicate.propertyId, "neq", predicate.value)
        : compileEqualityPredicate(predicate.propertyId, "neq", predicate.value)
    case "lt":
    case "lte":
    case "gt":
    case "gte": {
      const op = sqlComparisonOperator(predicate.op)
      if (predicate.scalarKind === "decimal") {
        return {
          sql: `(${jsonTypeExpression()} = 'string' AND (${jsonTextExpression()})::numeric ${op} ?::numeric)`,
          args: [predicate.propertyId, predicate.propertyId, predicate.value],
        }
      }
      if (isTextScalarKind(predicate.scalarKind)) {
        // The null rank makes the range a prefix of the property's sort index keys.
        return {
          sql: `(${nullRankExpression()} = 0 AND ${orderedValueExpression(predicate.scalarKind)} ${op} ?::text)`,
          args: [predicate.propertyId, predicate.propertyId, predicate.propertyId, predicate.value],
        }
      }

      return {
        sql: `${jsonValueExpression()} ${op} ?::text::jsonb`,
        args: [predicate.propertyId, jsonbValue(predicate.value)],
      }
    }
    case "in":
      return predicate.scalarKind === "decimal"
        ? compileDecimalInPredicate(predicate.propertyId, predicate.values)
        : compileInPredicate(predicate.propertyId, predicate.values, predicate.scalarKind)
    case "exists": {
      const sql = `jsonb_exists(properties, ?::text)`
      const item: CompiledPredicate = { sql, args: [predicate.propertyId] }
      return predicate.value ? item : negatePredicate(item)
    }
    case "contains":
      return compileContainsPredicate(predicate.propertyId, predicate.value)
  }
}

function compileDecimalEqualityPredicate(
  propertyId: string,
  op: "eq" | "neq",
  value: unknown
): CompiledPredicate {
  if (value === null) {
    const sql = `${jsonTypeExpression()} = 'null'`
    const item: CompiledPredicate = { sql, args: [propertyId] }
    return op === "eq" ? item : negatePredicate(item)
  }

  if (op === "eq") {
    return {
      sql: `(${jsonTypeExpression()} = 'string' AND (${jsonTextExpression()})::numeric = ?::numeric)`,
      args: [propertyId, propertyId, value],
    }
  }

  return {
    sql: `(${jsonTypeExpression()} IS NULL OR ${jsonTypeExpression()} = 'null' OR ${jsonTypeExpression()} <> 'string' OR (${jsonTextExpression()})::numeric <> ?::numeric)`,
    args: [propertyId, propertyId, propertyId, propertyId, value],
  }
}

function compileDecimalInPredicate(
  propertyId: string,
  values: readonly unknown[]
): CompiledPredicate {
  if (values.length === 0) return { sql: "0 = 1", args: [] }
  const nonNullValues = values.filter((value) => value !== null)
  const clauses: string[] = []
  const args: unknown[] = []

  if (nonNullValues.length !== values.length) {
    clauses.push(`${jsonTypeExpression()} = 'null'`)
    args.push(propertyId)
  }

  if (nonNullValues.length > 0) {
    clauses.push(
      `(${jsonTypeExpression()} = 'string' AND (${jsonTextExpression()})::numeric IN (${nonNullValues
        .map(() => "?::numeric")
        .join(", ")}))`
    )
    args.push(propertyId, propertyId, ...nonNullValues)
  }

  return {
    sql: `(${clauses.join(" OR ")})`,
    args,
  }
}

function negatePredicate(predicate: CompiledPredicate): CompiledPredicate {
  return {
    sql: `(NOT COALESCE((${predicate.sql}), false))`,
    args: predicate.args,
  }
}

function compileEqualityPredicate(
  propertyId: string,
  op: "eq" | "neq",
  value: unknown,
  scalarKind?: QueryScalarKind
): CompiledPredicate {
  if (value === null) {
    const sql = `${jsonTypeExpression()} = 'null'`
    const item: CompiledPredicate = { sql, args: [propertyId] }
    return op === "eq" ? item : negatePredicate(item)
  }

  if (typeof value === "string" && !(op === "eq" && hasJsonValueIndex(scalarKind))) {
    if (op === "eq") {
      return {
        sql: `(${jsonTypeExpression()} = 'string' AND ${jsonTextExpression()} = ?::text AND md5(${jsonTextExpression()}) = md5(?::text))`,
        args: [propertyId, propertyId, value, propertyId, value],
      }
    }

    return {
      sql: `(${jsonTypeExpression()} IS NULL OR ${jsonTypeExpression()} = 'null' OR ${jsonTypeExpression()} <> 'string' OR ${jsonTextExpression()} <> ?::text)`,
      args: [propertyId, propertyId, propertyId, propertyId, value],
    }
  }

  if (op === "eq") {
    return {
      sql: `${jsonValueExpression()} = ?::text::jsonb`,
      args: [propertyId, jsonbValue(value)],
    }
  }

  return {
    sql: `(${jsonTypeExpression()} IS NULL OR ${jsonTypeExpression()} = 'null' OR ${jsonValueExpression()} <> ?::text::jsonb)`,
    args: [propertyId, propertyId, propertyId, jsonbValue(value)],
  }
}

function compileInPredicate(
  propertyId: string,
  values: readonly unknown[],
  scalarKind?: QueryScalarKind
): CompiledPredicate {
  if (values.length === 0) return { sql: "0 = 1", args: [] }

  const nonNullValues = values.filter((value) => value !== null)
  const comparedAsText = (value: unknown): value is string =>
    typeof value === "string" && !hasJsonValueIndex(scalarKind)
  const stringValues = nonNullValues.filter(comparedAsText)
  const jsonbValues = nonNullValues.filter((value) => !comparedAsText(value))
  const clauses: string[] = []
  const args: unknown[] = []

  if (values.length !== nonNullValues.length) {
    clauses.push(`${jsonTypeExpression()} = 'null'`)
    args.push(propertyId)
  }

  if (stringValues.length > 0) {
    clauses.push(
      `(${jsonTypeExpression()} = 'string' AND ${jsonTextExpression()} IN (${stringValues
        .map(() => "?::text")
        .join(
          ", "
        )}) AND md5(${jsonTextExpression()}) IN (${stringValues.map(() => "md5(?::text)").join(", ")}))`
    )
    args.push(propertyId, propertyId, ...stringValues, propertyId, ...stringValues)
  }

  if (jsonbValues.length > 0) {
    clauses.push(
      `${jsonValueExpression()} IN (${jsonbValues.map(() => "?::text::jsonb").join(", ")})`
    )
    args.push(propertyId, ...jsonbValues.map(jsonbValue))
  }

  return {
    sql: `(${clauses.join(" OR ")})`,
    args,
  }
}

function compileContainsPredicate(propertyId: string, value: unknown): CompiledPredicate {
  const clauses: string[] = []
  const args: unknown[] = []

  if (typeof value === "string") {
    clauses.push(
      `(${jsonTypeExpression()} = 'string' AND position(?::text in ${jsonTextExpression()}) > 0)`
    )
    args.push(propertyId, value, propertyId)
  }

  clauses.push(
    `(${jsonTypeExpression()} = 'array' AND ${jsonValueExpression()} @> jsonb_build_array(?::text::jsonb))`
  )
  args.push(propertyId, propertyId, jsonbValue(value))

  if (typeof value === "string") {
    clauses.push(
      `(${jsonTypeExpression()} = 'object' AND jsonb_exists(${jsonValueExpression()}, ?::text))`
    )
    args.push(propertyId, propertyId, value)
  }

  return { sql: `(${clauses.join(" OR ")})`, args }
}

function compileTextPredicate(query: string, fields: readonly string[]): CompiledPredicate {
  const terms = tokenize(query)
  if (terms.length === 0) return { sql: "0 = 1", args: [] }

  const clauses = terms.map(() => {
    const fieldClauses = fields.map(
      () => `lower(coalesce(${jsonTextExpression()}, '')) LIKE ?::text`
    )
    return `(${fieldClauses.join(" OR ")})`
  })
  const args = terms.flatMap((term) =>
    fields.flatMap((field) => [field, `%${term.replace(/[\\%_]/g, "\\$&")}%`])
  )

  return { sql: `(${clauses.join(" AND ")})`, args }
}

function compileTextSearchPredicate(
  query: string,
  fields: readonly string[] | undefined,
  fieldsByObjectType: Readonly<Record<string, readonly string[]>> | undefined
): CompiledPredicate {
  const predicate =
    fields && fields.length > 0
      ? compileTextPredicate(query, fields)
      : compileScopedTextPredicate(query, fieldsByObjectType)

  if (!predicate) {
    throw new Error(
      "[SixbPg] PostgreSQL object text search requires fields or resolved text defaults"
    )
  }

  return predicate
}

function compileScopedTextPredicate(
  query: string,
  fieldsByObjectType: Readonly<Record<string, readonly string[]>> | undefined
): CompiledPredicate | null {
  const scopedPredicates: CompiledPredicate[] = []

  for (const [objectTypeId, fields] of Object.entries(fieldsByObjectType ?? {})) {
    if (fields.length === 0) continue
    const predicate = compileTextPredicate(query, fields)
    scopedPredicates.push({
      sql: `(object_type_id = ? AND ${predicate.sql})`,
      args: [objectTypeId, ...predicate.args],
    })
  }

  if (scopedPredicates.length === 0) return null

  return {
    sql: `(${scopedPredicates.map((predicate) => predicate.sql).join(" OR ")})`,
    args: scopedPredicates.flatMap((predicate) => predicate.args),
  }
}

function compileOrder(
  fields: readonly CompiledOrderField[],
  qualifier?: string,
  propertyColumn = "properties"
): CompiledOrder {
  const clauses: string[] = []
  const args: unknown[] = []

  for (const field of fields) {
    if (field.kind === "column") {
      clauses.push(
        `${columnExpression(field.column, qualifier)}${field.binary ? ' COLLATE "C"' : ""} ${field.direction.toUpperCase()}`
      )
      continue
    }

    const direction = field.direction === "desc" ? "DESC" : "ASC"
    clauses.push(
      `CASE WHEN ${jsonTypeExpression(propertyColumn)} IS NULL OR ${jsonTypeExpression(propertyColumn)} = 'null' THEN 1 ELSE 0 END ASC`,
      `${compiledPropertyValueExpression(field, propertyColumn)} ${direction}`
    )
    args.push(field.propertyId, field.propertyId, field.propertyId)
  }

  return { sql: clauses.join(", "), args, fields, propertyColumn }
}

function sortOrderFields(fields: readonly ObjectQuerySortField[]): readonly CompiledOrderField[] {
  const orderFields: CompiledOrderField[] = []
  for (const field of fields) {
    if (field.kind !== "property") {
      throw new Error("[SixbPg] PostgreSQL object storage does not support relevance sorting")
    }

    orderFields.push({
      kind: "property",
      propertyId: field.propertyId,
      direction: field.direction === "desc" ? "desc" : "asc",
      scalarKind: field.scalarKind,
    })
  }
  orderFields.push(...identityOrderFields(sortTieDirection(fields)))
  return orderFields
}

function identityOrderFields(direction: "asc" | "desc" = "asc"): readonly CompiledOrderField[] {
  return [
    { kind: "column", column: "object_type_id", direction },
    { kind: "column", column: "primary_id", direction },
  ]
}

/** Bound each disjoint cursor range before merging: OR would scan all preceding index entries. */
function compileKeysetRanges(
  fields: readonly CompiledOrderField[],
  cursor: readonly EncodedCursorValue[],
  propertyColumn: string
): CompiledPredicate[] {
  const ranges: CompiledPredicate[] = []
  const prefix: CompiledPredicate[] = []
  const addRange = (advance: CompiledPredicate) => {
    const parts = [...prefix, advance]
    ranges.push({
      sql: parts.map((part) => `(${part.sql})`).join(" AND "),
      args: parts.flatMap((part) => part.args),
    })
  }
  fields.forEach((field, index) => {
    const value = cursor[index]
    if (field.kind === "column") {
      const after = compileFieldAfter(field, value, propertyColumn)
      if (after) addRange(after)
      prefix.push(compileFieldEquality(field, value, propertyColumn))
      return
    }
    const rank = `CASE WHEN ${jsonTypeExpression(propertyColumn)} IS NULL OR ${jsonTypeExpression(propertyColumn)} = 'null' THEN 1 ELSE 0 END`
    if (!value.nullish) addRange({ sql: `${rank} = 1`, args: [field.propertyId, field.propertyId] })
    prefix.push({
      sql: `${rank} = ${value.nullish ? 1 : 0}`,
      args: [field.propertyId, field.propertyId],
    })
    if (value.nullish) return
    const expression = compiledPropertyValueExpression(field, propertyColumn)
    const parameter = compiledPropertyParameter(field, value.value)
    const args = [field.propertyId, parameter.value]
    addRange({
      sql: `${expression} ${field.direction === "desc" ? "<" : ">"} ${parameter.sql}`,
      args,
    })
    prefix.push({ sql: `${expression} = ${parameter.sql}`, args })
  })
  return ranges
}

function isIndexPageInput(query: ObjectQuery): boolean {
  switch (query.kind) {
    case "start":
      return true
    case "filter":
    case "text":
    case "sort":
    case "traverse":
      return isIndexPageInput(query.input)
    default:
      return false
  }
}

function compileKeysetPredicate(
  fields: readonly CompiledOrderField[],
  cursor: readonly EncodedCursorValue[],
  propertyColumn = "properties"
): CompiledPredicate {
  const disjuncts: CompiledPredicate[] = []

  for (let index = 0; index < fields.length; index += 1) {
    const equalityPredicates = fields
      .slice(0, index)
      .map((field, equalityIndex) =>
        compileFieldEquality(field, cursor[equalityIndex], propertyColumn)
      )
    const advancePredicate = compileFieldAfter(fields[index], cursor[index], propertyColumn)
    if (!advancePredicate) continue

    const parts = [...equalityPredicates, advancePredicate]
    disjuncts.push({
      sql: `(${parts.map((part) => part.sql).join(" AND ")})`,
      args: parts.flatMap((part) => part.args),
    })
  }

  if (disjuncts.length === 0) return { sql: "0 = 1", args: [] }

  return {
    sql: `(${disjuncts.map((part) => part.sql).join(" OR ")})`,
    args: disjuncts.flatMap((part) => part.args),
  }
}

function compileFieldEquality(
  field: CompiledOrderField,
  cursor: EncodedCursorValue,
  propertyColumn = "properties"
): CompiledPredicate {
  if (field.kind === "column") {
    return {
      sql: `${columnExpression(field.column)} = ?`,
      args: [cursor.value],
    }
  }

  if (cursor.nullish) {
    return {
      sql: `(${jsonTypeExpression(propertyColumn)} IS NULL OR ${jsonTypeExpression(propertyColumn)} = 'null')`,
      args: [field.propertyId, field.propertyId],
    }
  }

  const parameter = compiledPropertyParameter(field, cursor.value)

  return {
    sql: `(${jsonTypeExpression(propertyColumn)} IS NOT NULL AND ${jsonTypeExpression(propertyColumn)} != 'null' AND ${compiledPropertyValueExpression(field, propertyColumn)} = ${parameter.sql})`,
    args: [field.propertyId, field.propertyId, field.propertyId, parameter.value],
  }
}

function compileFieldAfter(
  field: CompiledOrderField,
  cursor: EncodedCursorValue,
  propertyColumn = "properties"
): CompiledPredicate | null {
  if (field.kind === "column") {
    return {
      sql: `${columnExpression(field.column)} ${field.direction === "desc" ? "<" : ">"} ?`,
      args: [cursor.value],
    }
  }

  if (cursor.nullish) return null

  const rankSql = `CASE WHEN ${jsonTypeExpression(propertyColumn)} IS NULL OR ${jsonTypeExpression(propertyColumn)} = 'null' THEN 1 ELSE 0 END`
  const valueOperator = field.direction === "desc" ? "<" : ">"
  const parameter = compiledPropertyParameter(field, cursor.value)

  return {
    sql: `(${rankSql} > 0 OR (${rankSql} = 0 AND ${compiledPropertyValueExpression(field, propertyColumn)} ${valueOperator} ${parameter.sql}))`,
    args: [
      field.propertyId,
      field.propertyId,
      field.propertyId,
      field.propertyId,
      field.propertyId,
      parameter.value,
    ],
  }
}

function encodePageToken(row: PgObjectQueryPageRow, fields: readonly CompiledOrderField[]): string {
  const properties = objectProperties(row._cursor_properties ?? row.properties)
  const token: EncodedPageToken = {
    version: 1,
    order: fields.map(orderFieldKey),
    values: fields.map((field) => cursorValueForField(row, properties, field)),
  }
  return `${PAGE_TOKEN_PREFIX}${Buffer.from(JSON.stringify(token)).toString("base64url")}`
}

function decodePageToken(
  token: string,
  fields: readonly CompiledOrderField[]
): readonly EncodedCursorValue[] {
  if (!token.startsWith(PAGE_TOKEN_PREFIX)) {
    throwInvalidPageToken("Invalid PostgreSQL object query page token")
  }

  const raw = token.slice(PAGE_TOKEN_PREFIX.length)
  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"))
  } catch {
    throwInvalidPageToken("Invalid PostgreSQL object query page token")
  }

  if (!isEncodedPageToken(decoded)) {
    throwInvalidPageToken("Invalid PostgreSQL object query page token")
  }

  const expectedOrder = fields.map(orderFieldKey)
  if (
    decoded.order.length !== expectedOrder.length ||
    decoded.order.some((field, index) => field !== expectedOrder[index])
  ) {
    throwInvalidPageToken("PostgreSQL object query page token does not match query order")
  }

  return decoded.values
}

function throwInvalidPageToken(message: string): never {
  throw new ObjectQueryExecutionError("invalid_page_token", message, "$.pageToken")
}

function isEncodedPageToken(value: unknown): value is EncodedPageToken {
  if (!isPlainObject(value)) return false
  if (value.version !== 1) return false
  if (!Array.isArray(value.order) || value.order.some((item) => typeof item !== "string")) {
    return false
  }
  if (!Array.isArray(value.values)) return false
  return value.values.every(
    (item) =>
      isPlainObject(item) &&
      typeof item.nullish === "boolean" &&
      (item.nullish || Object.hasOwn(item, "value"))
  )
}

function cursorValueForField(
  row: PgObjectQueryPageRow,
  properties: Record<string, unknown>,
  field: CompiledOrderField
): EncodedCursorValue {
  const value =
    field.kind === "column"
      ? field.column === "object_type_id"
        ? row.object_type_id
        : row.primary_id
      : properties[field.propertyId]

  return value === null || value === undefined ? { nullish: true } : { nullish: false, value }
}

function orderFieldKey(field: CompiledOrderField): string {
  return field.kind === "column"
    ? `column:${field.column}:${field.direction}`
    : `property:${field.propertyId}:${field.scalarKind ?? "json"}:${field.direction}`
}

function compiledPropertyValueExpression(
  field: Extract<CompiledOrderField, { kind: "property" }>,
  propertyColumn = "properties"
): string {
  return orderedValueExpression(field.scalarKind, propertyColumn)
}

/** The parameter a cursor value binds to, typed like `compiledPropertyValueExpression`. */
function compiledPropertyParameter(
  field: Extract<CompiledOrderField, { kind: "property" }>,
  value: unknown
): { sql: string; value: unknown } {
  if (field.scalarKind === "decimal") return { sql: "?::numeric", value }
  if (isTextScalarKind(field.scalarKind)) return { sql: "?::text", value }
  return { sql: "?::text::jsonb", value: jsonbValue(value) }
}

/**
 * The expression a property sorts and range-compares by. Strings compare by code point, as
 * SQLite and the in-memory store do: JSONB and the database's own collation would order case and
 * accents linguistically. Sort indexes repeat this expression, collation included.
 */
function orderedValueExpression(
  scalarKind: QueryScalarKind | undefined,
  propertyColumn = "properties"
): string {
  if (scalarKind === "decimal") return `(${jsonTextExpression(propertyColumn)})::numeric`
  if (isTextScalarKind(scalarKind)) return `((${jsonTextExpression(propertyColumn)}) COLLATE "C")`
  return `NULLIF(${jsonValueExpression(propertyColumn)}, 'null'::jsonb)`
}

/**
 * Strings whose equality index is on the JSON value, not on the text: preparation builds it, so a
 * filter has to compare the JSON value too, or PostgreSQL scans every row of the type.
 */
export function hasJsonValueIndex(scalarKind: QueryScalarKind | undefined): boolean {
  return scalarKind === "date" || scalarKind === "timestamp" || scalarKind === "uuid"
}

export function isTextScalarKind(scalarKind: QueryScalarKind | undefined): boolean {
  return scalarKind === "string" || scalarKind === "uuid"
}

function nullRankExpression(propertyColumn = "properties"): string {
  return `CASE WHEN ${jsonTypeExpression(propertyColumn)} IS NULL OR ${jsonTypeExpression(propertyColumn)} = 'null' THEN 1 ELSE 0 END`
}

function columnExpression(
  column: "object_type_id" | "primary_id" | "_vector_score",
  qualifier?: string
): string {
  return qualifier ? `${qualifier}.${column}` : column
}

function jsonValueExpression(column = "properties"): string {
  return `${column} -> (?::text)`
}

function jsonTextExpression(column = "properties"): string {
  return `${column} ->> (?::text)`
}

function jsonTypeExpression(column = "properties"): string {
  return `jsonb_typeof(${jsonValueExpression(column)})`
}

function jsonbValue(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString())
  const json = JSON.stringify(value)
  return json === undefined ? "null" : json
}

function tokenize(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0)
}

function sqlComparisonOperator(op: "lt" | "lte" | "gt" | "gte"): "<" | "<=" | ">" | ">=" {
  switch (op) {
    case "lt":
      return "<"
    case "lte":
      return "<="
    case "gt":
      return ">"
    case "gte":
      return ">="
  }
}

function numberPlaceholders(sql: string): string {
  let index = 0
  return sql.replace(/\?/g, () => `$${++index}`)
}

function numberCompiledQuery<T extends { sql: string; args: unknown[] }>(compiled: T): T {
  return {
    ...compiled,
    sql: numberPlaceholders(compiled.sql),
  }
}

function objectProperties(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    const parsed = JSON.parse(value) as unknown
    return isPlainObject(parsed) ? parsed : {}
  }

  return isPlainObject(value) ? value : {}
}

function identityRows<T>(rows: readonly T[]): readonly T[] {
  return rows
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
