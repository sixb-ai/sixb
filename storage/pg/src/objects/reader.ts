import { type ObjectQuery, ObjectQueryExecutionError } from "@sixb/core"
import { hasVectorProfile } from "@sixb/core/internal/query"
import type {
  CountObjectsInput,
  CountObjectsResult,
  ExistsObjectsInput,
  ExistsObjectsResult,
  FacetObjectsInput,
  FacetObjectsResult,
  LinkBatchKey,
  LinkDirection,
  ObjectBatchKey,
  ObjectLinkRow,
  ObjectReadStorage,
  ObjectRow,
  QueryObjectLinksInput,
  QueryObjectLinksResult,
  QueryObjectsInput,
  QueryObjectsResult,
} from "@sixb/core/storage"
import { linkBatchKey, objectBatchKey } from "@sixb/core/storage"
import type { PgWork } from "../admission"
import type { SQLClient, SqlParameter } from "../pg-client"
import { type PgStoreClient, runPgRead } from "../transactions"
import {
  type CompiledPgObjectQuery,
  compilePgObjectCountQuery,
  compilePgObjectExistsQuery,
  compilePgObjectFacetsQuery,
  compilePgObjectQuery,
  compilePgObjectStatement,
  DEFAULT_OBJECT_QUERY_SOURCE,
  type PgObjectQuerySource,
  type PgVectorSearchMethod,
  pgObjectsOfType,
} from "./query-compiler"
import { findPgSortIndexRead, type PgSortIndexCatalog } from "./query-indexes"
import type { PgSelectedObjectReadSource } from "./read-scope"
import {
  type FacetDatabaseRow,
  type LinkBatchDatabaseRow,
  type LinkDatabaseRow,
  linkIdentity,
  type ObjectBatchDatabaseRow,
  type ObjectDatabaseRow,
  type ObjectQueryDatabaseRow,
  type PropertyPermissionBatchDatabaseRow,
  queryRowToObject,
  rowToLink,
  rowToObject,
} from "./rows"
import { compilePgIndexedTextCount, compilePgIndexedTextFacets } from "./text-count-index"
import { hasPgVector, hasPgVectorIndex } from "./vector-indexes"

/** Candidates an index search keeps as it walks toward the nearest: pgvector's default is 40. */
const HNSW_EF_SEARCH = 100

/**
 * Execute object and link reads, using prepared access paths when the query shape allows it.
 *
 * On a pool, a query runs as work that may last, unless it names its objects (`pgQueryWork`), and
 * reads by id run as short work.
 */
export class PgObjectReader {
  constructor(
    private readonly sql: PgStoreClient,
    private readonly source: PgObjectQuerySource | PgSelectedObjectReadSource,
    /**
     * Ordered pages walk a prepared sort index when one fits. A selected source takes none: its
     * objects are the ones its paths reach, which no index over a type's rows orders.
     */
    private readonly sortIndexes?: PgSortIndexCatalog,
    /** Whether the reader sees so few objects of a type that its pages read them before ordering. */
    private readonly readsFewObjects?: (sql: SQLClient, objectTypeId: string) => Promise<boolean>
  ) {}

  /**
   * Choose how a vector search ranks: exactly while its eligible vectors are few enough to score
   * each, along its profile's index past that. Undefined for a query without one.
   *
   * The index search reads nearest vectors until `k` of them pass the query's filters. Its
   * options last for the transaction each vector read runs in alone.
   */
  private async planVectorSearch(
    sql: SQLClient,
    params: QueryObjectsInput | CountObjectsInput | ExistsObjectsInput | FacetObjectsInput
  ): Promise<PgVectorSearchMethod | undefined> {
    if (!hasVectorProfile(params.query)) return undefined
    const search = compilePgObjectQuery(params.projectId, params.query, {
      source: this.source,
    }).vectorSearch
    if (!search) return undefined

    if (!(await hasPgVector(sql))) {
      throw new ObjectQueryExecutionError(
        "vector_extension_missing",
        "PostgreSQL vector search requires pgvector installed in schema public (CREATE EXTENSION vector WITH SCHEMA public)."
      )
    }
    const [row] = await sql.unsafe<{ total: string | number }[]>(
      search.count.sql,
      search.count.args as SqlParameter[]
    )
    if (Number(row?.total ?? 0) <= search.exactLimit) return "exact"

    if (!(await hasPgVectorIndex(sql, search.index))) {
      throw new ObjectQueryExecutionError(
        "vector_index_missing",
        `A search of more than ${search.exactLimit} vectors at this dimension reads the profile's index, which is not built yet: \`sixb db migrate\` builds it, with pgvector 0.8.0 or later.`
      )
    }
    await sql`
      SELECT set_config('hnsw.iterative_scan', 'relaxed_order', true),
        set_config('hnsw.ef_search', ${String(Math.max(HNSW_EF_SEARCH, search.k))}, true)`
    return "index"
  }

  async queryObjects(params: QueryObjectsInput): Promise<QueryObjectsResult> {
    const work = pgQueryWork(params.query, "long")
    if (params.includeTotal === false) {
      return runPgRead(this.sql, work, async (sql) =>
        this.readPage(sql, await this.compilePage(sql, params))
      )
    }

    // The total takes its turn among the aggregates, and the page never waits for one it does not
    // need: each is admitted on its own.
    const compiled = await runPgRead(this.sql, work, (sql) => this.compilePage(sql, params))
    const total = await runPgRead(this.sql, pgQueryWork(params.query, "aggregate"), (sql) =>
      this.readQueryTotal(sql, params, compiled)
    )
    return runPgRead(this.sql, work, (sql) => this.readPage(sql, compiled, total))
  }

  private async readPage(
    sql: SQLClient,
    compiled: CompiledPgObjectQuery,
    total?: number
  ): Promise<QueryObjectsResult> {
    const rawRows = await sql.unsafe<ObjectQueryDatabaseRow[]>(
      compiled.sql,
      compiled.args as SqlParameter[]
    )
    const rows = compiled.trimRows(rawRows) as readonly ObjectQueryDatabaseRow[]
    let hasMore = compiled.hasMore(rawRows.length, total)
    if (total === undefined && compiled.hasMoreProbe) {
      const probe = compiled.hasMoreProbe
      const candidates = await sql.unsafe(probe.sql, probe.args as SqlParameter[])
      hasMore = probe.hasMore(candidates.length)
    }

    return {
      objects: rows.map((row) => queryRowToObject(row)),
      hasMore,
      nextPageToken: compiled.nextPageToken(rows, rawRows.length),
      ...(total === undefined ? {} : { total }),
    }
  }

  /** Use the ordered traversal path only when its bounded probe finds a broad fanout. */
  private async compilePage(
    sql: SQLClient,
    params: QueryObjectsInput
  ): Promise<CompiledPgObjectQuery> {
    const vectorSearch = await this.planVectorSearch(sql, params)
    const source = this.source
    let sortIndex = this.sortIndexes
      ? await findPgSortIndexRead(sql, this.sortIndexes, params.projectId, params.query)
      : undefined

    // Walking the index would check nearly every object to find the few this reader sees.
    const unorderedStart =
      sortIndex !== undefined &&
      (await this.readsFewObjects?.(sql, sortIndex.objectTypeId)) === true
    if (unorderedStart) sortIndex = undefined

    let compiled = compilePgObjectQuery(params.projectId, params.query, {
      sortIndex,
      unorderedStart,
      includeTotal: params.includeTotal,
      source,
      vectorSearch,
    })
    if (compiled.traversalProbe) {
      const probe = compiled.traversalProbe
      const candidates = await sql.unsafe(probe.sql, probe.args as SqlParameter[])
      if (candidates.length > probe.limit) {
        compiled = compilePgObjectQuery(params.projectId, params.query, {
          includeTotal: params.includeTotal,
          source,
          correlatedTraversal: true,
          sortIndex,
          unorderedStart,
          vectorSearch,
        })
      }
    }
    return compiled
  }

  private async readQueryTotal(
    sql: SQLClient,
    params: QueryObjectsInput,
    compiled: CompiledPgObjectQuery
  ): Promise<number> {
    if (this.source === DEFAULT_OBJECT_QUERY_SOURCE) {
      const indexed = await compilePgIndexedTextCount(
        sql,
        params.projectId,
        totalCountInput(params.query)
      )
      if (indexed) {
        const [row] = await sql.unsafe(indexed.sql, indexed.args as SqlParameter[])
        return Number(row?.count ?? 0)
      }
    }
    return readTotal(sql, compiled)
  }

  async countObjects(params: CountObjectsInput): Promise<CountObjectsResult> {
    return runPgRead(this.sql, pgQueryWork(params.query, "aggregate"), async (sql) => {
      const vectorSearch = await this.planVectorSearch(sql, params)
      const source = this.source
      const indexed =
        source === DEFAULT_OBJECT_QUERY_SOURCE
          ? await compilePgIndexedTextCount(sql, params.projectId, stripOuterRowShape(params.query))
          : undefined
      const compiled =
        indexed ??
        compilePgObjectCountQuery(params.projectId, stripOuterRowShape(params.query), {
          source,
          vectorSearch,
        })
      const [row] = await sql.unsafe<{ count: string | number | bigint }[]>(
        compiled.sql,
        compiled.args as SqlParameter[]
      )
      return { count: Number(row?.count ?? 0) }
    })
  }

  async existsObjects(params: ExistsObjectsInput): Promise<ExistsObjectsResult> {
    return runPgRead(this.sql, pgQueryWork(params.query, "long"), async (sql) => {
      const vectorSearch = await this.planVectorSearch(sql, params)
      const compiled = compilePgObjectExistsQuery(
        params.projectId,
        stripOuterRowShape(params.query),
        { source: this.source, vectorSearch }
      )
      const [row] = await sql.unsafe<unknown[]>(compiled.sql, compiled.args as SqlParameter[])
      return { exists: row !== undefined }
    })
  }

  async facetObjects(params: FacetObjectsInput): Promise<FacetObjectsResult> {
    const rows = await runPgRead(this.sql, pgQueryWork(params.query, "aggregate"), async (sql) => {
      const vectorSearch = await this.planVectorSearch(sql, params)
      const source = this.source
      const indexed =
        source === DEFAULT_OBJECT_QUERY_SOURCE
          ? await compilePgIndexedTextFacets(
              sql,
              params.projectId,
              stripOuterRowShape(params.query),
              params.facets
            )
          : undefined
      const compiled =
        indexed ??
        compilePgObjectFacetsQuery(
          params.projectId,
          stripOuterRowShape(params.query),
          params.facets,
          { source, vectorSearch }
        )
      return sql.unsafe<(FacetDatabaseRow & { facet_index: number })[]>(
        compiled.sql,
        compiled.args as SqlParameter[]
      )
    })

    const facets = params.facets.map((facet) => ({
      propertyId: facet.propertyId,
      buckets: [] as { value: unknown; count: number }[],
    }))
    let total = 0
    for (const row of rows) {
      if (row.facet_index === -1) {
        total = Number(row.count)
      } else {
        facets[row.facet_index]?.buckets.push({
          value: pgFacetValue(row.value_type, row.value_text),
          count: Number(row.count),
        })
      }
    }

    return { total, facets }
  }

  async getByPrimaryId(params: {
    projectId: string
    objectTypeId: string
    primaryId: string
  }): Promise<ObjectRow | null> {
    const sql = this.sql
    const source = this.source
    const objects = pgObjectsOfType(source, params.objectTypeId)
    const statement = compilePgObjectStatement(
      `
        SELECT *
        FROM ${objects.table}
        WHERE project_id = ? AND object_type_id = ? AND primary_id = ? ${objects.filter}
      `,
      [params.projectId, params.objectTypeId, params.primaryId, ...objects.args],
      source
    )
    const [row] = await sql.unsafe<ObjectDatabaseRow[]>(
      statement.sql,
      statement.args as SqlParameter[]
    )

    return row ? rowToObject(row) : null
  }

  /** On a selected source, the holder must be in scope and selected for the property. */
  async getByUniqueValue(
    params: Parameters<ObjectReadStorage["getByUniqueValue"]>[0]
  ): Promise<ObjectRow | null> {
    const source = this.source
    const selected = "objectPropertyPermissionsTable" in source
    const permitted = selected
      ? `AND EXISTS (
           SELECT 1 FROM ${source.objectPropertyPermissionsTable} AS permitted
           WHERE permitted.project_id = objects.project_id
             AND permitted.object_type_id = objects.object_type_id
             AND permitted.primary_id = objects.primary_id
             AND permitted.property_id = held.property_id
         )`
      : ""
    const statement = compilePgObjectStatement(
      `
        SELECT objects.*
        FROM object_unique_values AS held
        JOIN ${source.objectsTable} AS objects
          ON objects.project_id = held.project_id
         AND objects.object_type_id = held.object_type_id
         AND objects.primary_id = held.primary_id
        WHERE held.project_id = ? AND held.object_type_id = ? AND held.property_id = ?
          AND held.value_hash = sha256(convert_to(?, 'UTF8')) AND held.value_key = ?
          ${permitted}
      `,
      [params.projectId, params.objectTypeId, params.propertyId, params.valueKey, params.valueKey],
      source
    )
    const [row] = await this.sql.unsafe<ObjectDatabaseRow[]>(
      statement.sql,
      statement.args as SqlParameter[]
    )

    return row ? rowToObject(row) : null
  }

  async selectsObjectProperties(
    params: Parameters<ObjectReadStorage["selectsObjectProperties"]>[0]
  ): Promise<readonly boolean[]> {
    const sql = this.sql
    const source = this.source
    const result = params.items.map(() => false)
    if (params.items.length === 0) return result

    const items = params.items.map((item, batchIndex) => ({ ...item, batchIndex }))
    const selected = "objectPropertyPermissionsTable" in source
    const storedTable = selected ? source.objectPropertyPermissionsTable : source.objectsTable
    const propertyJoin = selected ? 'AND stored.property_id = requested."propertyId"' : ""
    const statement = compilePgObjectStatement(
      `
        SELECT DISTINCT requested."batchIndex" AS _batch_index
        FROM ${storedTable} AS stored
        JOIN jsonb_to_recordset(?::text::jsonb)
          AS requested(
            "objectTypeId" text,
            "primaryId" text,
            "propertyId" text,
            "batchIndex" integer
          )
          ON stored.object_type_id = requested."objectTypeId"
         AND stored.primary_id = requested."primaryId"
         ${propertyJoin}
        WHERE stored.project_id = ?
      `,
      [JSON.stringify(items), params.projectId],
      source
    )
    const rows = await sql.unsafe<PropertyPermissionBatchDatabaseRow[]>(
      statement.sql,
      statement.args as SqlParameter[]
    )
    for (const row of rows) result[row._batch_index] = true
    return result
  }

  async listLinks(params: {
    projectId: string
    objectTypeId: string
    objectId: string
    linkId?: string
    direction?: LinkDirection
  }): Promise<readonly ObjectLinkRow[]> {
    const sql = this.sql
    const source = this.source
    const direction = params.direction ?? "outgoing"
    const directionWhere =
      direction === "incoming"
        ? "target_type_id = ? AND target_id = ?"
        : direction === "both"
          ? "((source_type_id = ? AND source_id = ?) OR (target_type_id = ? AND target_id = ?))"
          : "source_type_id = ? AND source_id = ?"
    const args: unknown[] =
      direction === "both"
        ? [
            params.projectId,
            params.objectTypeId,
            params.objectId,
            params.objectTypeId,
            params.objectId,
          ]
        : [params.projectId, params.objectTypeId, params.objectId]
    const query = `SELECT * FROM ${source.linksTable} WHERE project_id = ? AND ${directionWhere}${
      params.linkId ? " AND link_id = ?" : ""
    }`
    if (params.linkId) args.push(params.linkId)
    const statement = compilePgObjectStatement(query, args, source)
    const rows = await sql.unsafe<LinkDatabaseRow[]>(
      statement.sql,
      statement.args as SqlParameter[]
    )

    return rows.map((row) => rowToLink(row))
  }

  async getByPrimaryIdBatch(params: {
    projectId: string
    items: readonly { objectTypeId: string; primaryId: string }[]
  }): Promise<Map<ObjectBatchKey, ObjectRow>> {
    const sql = this.sql
    const source = this.source
    const result = new Map<ObjectBatchKey, ObjectRow>()
    if (params.items.length === 0) return result

    const requestedByType = new Map<string, { primaryId: string; batchIndex: number }[]>()
    for (const [batchIndex, item] of params.items.entries()) {
      const requested = requestedByType.get(item.objectTypeId) ?? []
      requested.push({ primaryId: item.primaryId, batchIndex })
      requestedByType.set(item.objectTypeId, requested)
    }

    // One branch per type, each naming it, so PostgreSQL plans only the requested types'
    // partitions. Matched on a requested row's type, it would plan every partition of objects.
    const branches: string[] = []
    const args: unknown[] = []
    for (const [objectTypeId, requested] of requestedByType) {
      const objects = pgObjectsOfType(source, objectTypeId)
      branches.push(`
        SELECT object.*, requested."batchIndex" AS _batch_index
        FROM jsonb_to_recordset(?::text::jsonb)
          AS requested("primaryId" text, "batchIndex" integer)
        JOIN ${objects.table} AS object
          ON object.project_id = ?
         AND object.object_type_id = ?::text
         AND object.primary_id = requested."primaryId"
         ${objects.filter}
      `)
      args.push(JSON.stringify(requested), params.projectId, objectTypeId, ...objects.args)
    }

    const statement = compilePgObjectStatement(branches.join(" UNION ALL "), args, source)
    const rows = await sql.unsafe<ObjectBatchDatabaseRow[]>(
      statement.sql,
      statement.args as SqlParameter[]
    )
    const rowsByIndex = new Map(rows.map((row) => [row._batch_index, row]))
    for (const [index, item] of params.items.entries()) {
      const row = rowsByIndex.get(index)
      if (row) result.set(objectBatchKey(item.objectTypeId, item.primaryId), rowToObject(row))
    }
    return result
  }

  async listLinksBatch(params: {
    projectId: string
    direction?: LinkDirection
    items: readonly { objectTypeId: string; objectId: string; linkId: string }[]
  }): Promise<Map<LinkBatchKey, ObjectLinkRow[]>> {
    const sql = this.sql
    const source = this.source
    const result = new Map<LinkBatchKey, ObjectLinkRow[]>()
    if (params.items.length === 0) return result

    const direction = params.direction ?? "outgoing"
    const outgoing =
      'stored.source_type_id = requested."objectTypeId" AND stored.source_id = requested."objectId"'
    const incoming =
      'stored.target_type_id = requested."objectTypeId" AND stored.target_id = requested."objectId"'
    const items = params.items.map((item, batchIndex) => ({ ...item, batchIndex }))
    const requestedSql = `
      jsonb_to_recordset(?::text::jsonb)
        AS requested(
          "objectTypeId" text,
          "objectId" text,
          "linkId" text,
          "batchIndex" integer
        )
    `
    const table = source.linksTable
    const selectedSql =
      direction === "both"
        ? `
          SELECT stored.*, requested."batchIndex" AS _batch_index
          FROM ${requestedSql}
          CROSS JOIN LATERAL (
            SELECT outgoing_link.*
            FROM ${table} AS outgoing_link
            WHERE outgoing_link.project_id = ?
              AND outgoing_link.source_type_id = requested."objectTypeId"
              AND outgoing_link.source_id = requested."objectId"
              AND outgoing_link.link_id = requested."linkId"

            UNION

            SELECT incoming_link.*
            FROM ${table} AS incoming_link
            WHERE incoming_link.project_id = ?
              AND incoming_link.target_type_id = requested."objectTypeId"
              AND incoming_link.target_id = requested."objectId"
              AND incoming_link.link_id = requested."linkId"
          ) AS stored
        `
        : `
          SELECT stored.*, requested."batchIndex" AS _batch_index
          FROM ${requestedSql}
          JOIN ${table} AS stored
            ON ${direction === "incoming" ? incoming : outgoing}
           AND stored.link_id = requested."linkId"
          WHERE stored.project_id = ?
        `
    const statement = compilePgObjectStatement(
      `
        ${selectedSql}
        ORDER BY
          _batch_index,
          source_type_id COLLATE "C",
          source_id COLLATE "C",
          link_id COLLATE "C",
          target_type_id COLLATE "C",
          target_id COLLATE "C"
      `,
      direction === "both"
        ? [JSON.stringify(items), params.projectId, params.projectId]
        : [JSON.stringify(items), params.projectId],
      source
    )
    const rows = await sql.unsafe<LinkBatchDatabaseRow[]>(
      statement.sql,
      statement.args as SqlParameter[]
    )
    const rowsByIndex = params.items.map(() => new Map<string, ObjectLinkRow>())
    for (const row of rows) {
      const link = rowToLink(row)
      rowsByIndex[row._batch_index]?.set(linkIdentity(link), link)
    }
    for (const [index, item] of params.items.entries()) {
      const links = [...(rowsByIndex[index]?.values() ?? [])]
      if (links.length > 0) {
        result.set(linkBatchKey(item.objectTypeId, item.objectId, item.linkId), links)
      }
    }
    return result
  }

  async queryLinks(params: QueryObjectLinksInput): Promise<QueryObjectLinksResult> {
    const sql = this.sql
    const source = this.source
    if (params.objectRefs.length === 0 || params.endpointObjectTypeIds?.length === 0) {
      return { links: [], hasMore: false }
    }

    const requestedJson = JSON.stringify(params.objectRefs)
    const args: unknown[] =
      params.direction === "both"
        ? [requestedJson, params.projectId, params.projectId]
        : [requestedJson, params.projectId]
    const addArg = (value: unknown): string => {
      args.push(value)
      return "?"
    }
    const requestedSql = `
      jsonb_to_recordset(?::text::jsonb)
        AS requested("objectTypeId" text, "primaryId" text)
    `
    const table = source.linksTable
    const incidentSql =
      params.direction === "both"
        ? `
          SELECT DISTINCT link.*
          FROM ${requestedSql}
          CROSS JOIN LATERAL (
            SELECT outgoing_link.*
            FROM ${table} AS outgoing_link
            WHERE outgoing_link.project_id = ?
              AND outgoing_link.source_type_id = requested."objectTypeId"
              AND outgoing_link.source_id = requested."primaryId"

            UNION

            SELECT incoming_link.*
            FROM ${table} AS incoming_link
            WHERE incoming_link.project_id = ?
              AND incoming_link.target_type_id = requested."objectTypeId"
              AND incoming_link.target_id = requested."primaryId"
          ) AS link
        `
        : `
          SELECT DISTINCT link.*
          FROM ${requestedSql}
          JOIN ${table} AS link
            ON requested."objectTypeId" = link.${params.direction === "incoming" ? "target_type_id" : "source_type_id"}
           AND requested."primaryId" = link.${params.direction === "incoming" ? "target_id" : "source_id"}
          WHERE link.project_id = ?
        `

    const predicates: string[] = []
    if (params.linkId !== undefined) {
      predicates.push(`link_id = ${addArg(params.linkId)}::text`)
    }
    if (params.endpointObjectTypeIds !== undefined) {
      const allowedTypes = JSON.stringify([...new Set(params.endpointObjectTypeIds)])
      predicates.push(
        `source_type_id IN (SELECT jsonb_array_elements_text(${addArg(allowedTypes)}::text::jsonb))`,
        `target_type_id IN (SELECT jsonb_array_elements_text(${addArg(allowedTypes)}::text::jsonb))`
      )
    }
    if (params.after) {
      const cursor = params.after.map((value) => `${addArg(value)}::text COLLATE "C"`)
      predicates.push(
        `(
          source_type_id COLLATE "C",
          source_id COLLATE "C",
          link_id COLLATE "C",
          target_type_id COLLATE "C",
          target_id COLLATE "C"
        ) > (${cursor.join(", ")})`
      )
    }
    const limit = addArg(params.limit + 1)
    const whereSql = predicates.length > 0 ? `WHERE ${predicates.join(" AND ")}` : ""
    const statement = compilePgObjectStatement(
      `
        SELECT *
        FROM (${incidentSql}) AS incident
        ${whereSql}
        ORDER BY
          source_type_id COLLATE "C",
          source_id COLLATE "C",
          link_id COLLATE "C",
          target_type_id COLLATE "C",
          target_id COLLATE "C"
        LIMIT ${limit}
      `,
      args,
      source
    )
    const rows = await sql.unsafe<LinkDatabaseRow[]>(
      statement.sql,
      statement.args as SqlParameter[]
    )

    return {
      links: rows.slice(0, params.limit).map((row) => rowToLink(row)),
      hasMore: rows.length > params.limit,
    }
  }

  async list(
    params: Parameters<ObjectReadStorage["list"]>[0]
  ): Promise<{ objects: readonly ObjectRow[]; hasMore: boolean; total: number }> {
    const source = this.source
    const queryOffset = params.offset ?? 0
    const limit = params.limit ?? 50
    const orderBy = params.orderBy ?? "updatedAt"
    const order = params.order ?? "desc"
    const orderColumn =
      orderBy === "primaryId" ? "primary_id" : orderBy === "createdAt" ? "created_at" : "updated_at"
    const typed =
      typeof params.objectTypeId === "string"
        ? pgObjectsOfType(source, params.objectTypeId)
        : { table: source.objectsTable, filter: "", args: [] }
    const filters = ["project_id = ?"]
    const args: unknown[] = [params.projectId]
    if (typeof params.objectTypeId === "string") {
      filters.push(`object_type_id = ? ${typed.filter}`)
      args.push(params.objectTypeId, ...typed.args)
    } else if (params.objectTypeId !== undefined) {
      filters.push("object_type_id IN (SELECT jsonb_array_elements_text(?::text::jsonb))")
      args.push(JSON.stringify(params.objectTypeId))
    }
    if (params.primaryIdPrefix) {
      filters.push("primary_id LIKE ?")
      args.push(`${params.primaryIdPrefix}%`)
    }
    if (params.primaryIdSuffix) {
      filters.push("primary_id LIKE ?")
      args.push(`%${params.primaryIdSuffix}`)
    }
    if (params.updatedAfter) {
      filters.push("updated_at >= ?")
      args.push(params.updatedAfter)
    }
    if (params.updatedBefore) {
      filters.push("updated_at <= ?")
      args.push(params.updatedBefore)
    }
    if (params.createdAfter) {
      filters.push("created_at >= ?")
      args.push(params.createdAfter)
    }
    if (params.createdBefore) {
      filters.push("created_at <= ?")
      args.push(params.createdBefore)
    }

    const objectsTable = typed.table
    const whereSql = filters.join(" AND ")
    const countStatement = compilePgObjectStatement(
      `SELECT COUNT(*)::int AS total FROM ${objectsTable} WHERE ${whereSql}`,
      args,
      source
    )
    const fetchLimit = limit + 1
    const rowsStatement = compilePgObjectStatement(
      `
        SELECT * FROM ${objectsTable}
        WHERE ${whereSql}
        ORDER BY ${orderColumn} ${order === "asc" ? "ASC" : "DESC"}
        LIMIT ? OFFSET ?
      `,
      [...args, fetchLimit, queryOffset],
      source
    )

    return runPgRead(this.sql, "long", async (sql) => {
      const [countResult] = await sql.unsafe<{ total: number }[]>(
        countStatement.sql,
        countStatement.args as SqlParameter[]
      )
      const total = countResult?.total ?? 0
      if (limit === 0) return { objects: [], hasMore: queryOffset < total, total }

      const rows = await sql.unsafe<ObjectDatabaseRow[]>(
        rowsStatement.sql,
        rowsStatement.args as SqlParameter[]
      )
      return {
        objects: rows.slice(0, limit).map((row) => rowToObject(row)),
        hasMore: rows.length > limit,
        total,
      }
    })
  }
}

/**
 * The work a query is: short when it names its objects and follows no link from them, whose
 * filters then only see those objects, else `lasting`.
 */
export function pgQueryWork(query: ObjectQuery, lasting: "long" | "aggregate"): PgWork {
  return namesItsObjects(query) ? "short" : lasting
}

function namesItsObjects(query: ObjectQuery): boolean {
  switch (query.kind) {
    case "refs":
      return true
    case "start":
    case "traverse":
      return false
    case "set":
      return query.inputs.every(namesItsObjects)
    default:
      return namesItsObjects(query.input)
  }
}

async function readTotal(sql: SQLClient, compiled: CompiledPgObjectQuery): Promise<number> {
  const [row] = await sql.unsafe<
    {
      total: string | number | bigint
    }[]
  >(compiled.totalSql, compiled.totalArgs as SqlParameter[])
  return Number(row?.total ?? 0)
}

function pgFacetValue(valueType: string | null, valueText: string | null): unknown {
  switch (valueType) {
    case "string":
      return valueText ?? ""
    case "number":
      return valueText === null ? null : Number(valueText)
    case "boolean":
      return valueText === "true"
    case "null":
      return null
    case "array":
    case "object":
      return valueText === null ? null : JSON.parse(valueText)
    default:
      return valueText
  }
}

// A page's total counts its input, including any inner limit/page. Do not strip those bounds.
function totalCountInput(query: ObjectQuery): ObjectQuery {
  switch (query.kind) {
    case "sort":
    case "project":
    case "expand":
      return totalCountInput(query.input)
    case "limit":
    case "page":
      return query.input
    default:
      return query
  }
}

function stripOuterRowShape(query: ObjectQuery): ObjectQuery {
  switch (query.kind) {
    case "limit":
    case "page":
    case "project":
    case "sort":
      return stripOuterRowShape(query.input)
    default:
      return query
  }
}

export function assertLinkQueryLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error("Object link query limit must be a positive safe integer.")
  }
}
