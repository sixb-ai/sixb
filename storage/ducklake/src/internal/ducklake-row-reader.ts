import type { DatasetColumnDefinition, DatasetRow } from "@sixb/core"
import type { DatasetVersion, ReadDatasetRowsInput } from "@sixb/core/lake-storage"
import { LakeStorageError } from "@sixb/core/lake-storage"
import type { DuckLakeStorageOptions } from "../types"
import { getBigIntLike, getString } from "./duckdb-row"
import type { DuckDbRows } from "./duckdb-rows"
import type { DuckDbQueryRuntime } from "./duckdb-runtime"
import type { DuckLakeConnectionManager } from "./ducklake-connection-manager"
import { type DatasetTableRef, resolveDatasetTableRef } from "./ducklake-dataset-table-ref"
import type { DuckLakeSnapshotReader } from "./ducklake-snapshot-reader"
import { memoryLimitMb } from "./lake-limits"
import {
  BLOCK_ROW_IDS,
  FIRST_PAGE_ROWS,
  pageBytes,
  type RowIdRange,
  type RowPage,
  RowPages,
  RowWidth,
} from "./row-pages"
import { normalizeReadValue } from "./schema"
import { qualifiedTableName, quoteIdentifier } from "./sql"
import { parseVersionId } from "./versions"

interface RowRead {
  readonly columns: readonly DatasetColumnDefinition[]
  readonly columnsSql: string
  readonly relation: string
  readonly pages: RowPages
}

/**
 * Reads dataset rows from DuckLake snapshots, in row id order, which no later compaction changes.
 *
 * A read is a series of pages. Each is a query of its own over a range of row ids, which opens only
 * the files and row groups that hold them. Between two pages the read has no transaction open and
 * no catalog connection: a consumer can take its time, or write to the lake. DuckDB fetches a page
 * while the consumer works through the one before, so a read holds two at most, whatever the size
 * of the dataset. Pages are sized to fit, together, in DuckDB's memory for one operation, or for
 * one read when more reads are open than operations run.
 */
export class DuckLakeRowReader {
  private readonly memoryLimitBytes: number

  constructor(
    private readonly options: DuckLakeStorageOptions,
    private readonly connections: DuckLakeConnectionManager,
    private readonly snapshots: DuckLakeSnapshotReader
  ) {
    this.memoryLimitBytes = memoryLimitMb(options.duckdb?.config) * 1024 * 1024
  }

  async *readRows(input: ReadDatasetRowsInput): AsyncIterable<DatasetRow> {
    const read = await this.connections.acquireRead(input.signal)
    // A paused consumer runs no query: a cancelled read lets file deletion go on without it.
    read.signal.addEventListener("abort", read.release, { once: true })

    const width = new RowWidth()
    let ahead: Promise<DuckDbRows | null> | undefined

    try {
      const { rows, first } = await this.begin(input, read.signal)
      let page = first

      while (page !== null) {
        try {
          read.signal.throwIfAborted()

          for await (const batch of page.batches()) {
            for (const raw of batch) {
              read.signal.throwIfAborted()
              const row = normalizeRow(raw, rows.columns)
              width.measure(row)
              yield row
            }

            ahead ??= this.fetchAhead(rows, width.pageRows(this.pageBytes()))
          }
        } finally {
          page.close()
        }

        page = (await ahead) ?? null
        ahead = undefined
      }
    } finally {
      read.signal.removeEventListener("abort", read.release)
      // The consumer left early: file deletion waits for the query it left behind.
      const unread = await ahead?.catch(() => null)
      unread?.close()
      read.release()
    }
  }

  /** Resolves the version once, so every page names the same snapshot, and reads the first page. */
  private begin(
    input: ReadDatasetRowsInput,
    signal: AbortSignal
  ): Promise<{ readonly rows: RowRead; readonly first: DuckDbRows | null }> {
    return this.connections.withAttachedRuntime(async (runtime) => {
      signal.throwIfAborted()
      const tableRef = await resolveDatasetTableRef(this.options, runtime, input.datasetId)
      if (!tableRef) {
        throw new LakeStorageError(`[SixbDuckLake] Unknown dataset '${input.datasetId}'.`)
      }

      const version = await this.resolveVersion(runtime, tableRef, input.versionId)
      const columns = this.resolveReadColumns(tableRef.datasetId, version.schema, input.columns)
      const source = await this.rowSource(runtime, tableRef, version)

      const rows: RowRead = {
        columns,
        columnsSql: columns.map(({ name }) => source.columnSql(name)).join(", "),
        relation: source.relation,
        pages: new RowPages(await countBlocks(runtime, source.relation), {
          offset: Math.max(0, Math.trunc(input.offset ?? 0)),
          limit: input.limit === undefined ? undefined : Math.max(0, Math.trunc(input.limit)),
        }),
      }

      // A few rows tell how wide they are, which sizes the pages after them.
      const page = await rows.pages.next(FIRST_PAGE_ROWS, (range) =>
        listRowIds(runtime, rows.relation, range)
      )
      return { rows, first: page && (await runtime.queryRows(pageSql(rows, page))) }
    })
  }

  /**
   * What the next page may hold. Reads hold their pages outside the operations' turns, and can
   * outnumber them: pipelines reading two inputs, a projection beside them. Memory is then shared
   * by the reads open when the page is planned, and a read's pages shrink as others start.
   */
  private pageBytes(): number {
    const reads = Math.max(this.connections.maxConcurrentOperations, this.connections.openReads)
    return pageBytes(this.memoryLimitBytes, reads)
  }

  private fetchAhead(rows: RowRead, maxRows: number): Promise<DuckDbRows | null> {
    if (rows.pages.ended) {
      return Promise.resolve(null)
    }

    // A lease runs its work again when it loses its connection: taking the page is left out of it.
    const fetched = (async () => {
      const page = await rows.pages.next(maxRows, (range) =>
        this.connections.withAttachedRuntime((runtime) => listRowIds(runtime, rows.relation, range))
      )
      return (
        page &&
        this.connections.withAttachedRuntime((runtime) => runtime.queryRows(pageSql(rows, page)))
      )
    })()
    // The reader sees a failure once it is done with the page before.
    fetched.catch(() => {})
    return fetched
  }

  /**
   * The version's table as `source`, whose `rowid` is DuckLake's row id. A dataset's own `rowid`
   * column would hide it: that column is read under another name.
   */
  private async rowSource(
    runtime: DuckDbQueryRuntime,
    tableRef: DatasetTableRef,
    version: DatasetVersion
  ): Promise<{ readonly relation: string; readonly columnSql: (name: string) => string }> {
    const table = qualifiedTableName(this.options, tableRef.tableName)
    const at = `AT (VERSION => ${parseVersionId(version.versionId)})`
    const isRowId = (name: string) => name.toLowerCase() === "rowid"

    if (!version.schema.columns.some(({ name }) => isRowId(name))) {
      return {
        relation: `${table} AS source ${at}`,
        columnSql: (name) => `source.${quoteIdentifier(name)}`,
      }
    }

    // An alias names the table's columns by position, which the schema's order may not be.
    const described = await runtime.query(`DESCRIBE SELECT * FROM ${table} ${at}`)
    const names = described.map((row) => getString(row, "column_name"))
    let renamed = "rowid_column"
    while (names.some((name) => name.toLowerCase() === renamed)) renamed += "_"

    const aliases = names.map((name) => quoteIdentifier(isRowId(name) ? renamed : name)).join(", ")
    return {
      relation: `${table} AS source(${aliases}) ${at}`,
      columnSql: (name) =>
        isRowId(name)
          ? `source.${quoteIdentifier(renamed)} AS ${quoteIdentifier(name)}`
          : `source.${quoteIdentifier(name)}`,
    }
  }

  private async resolveVersion(
    runtime: DuckDbQueryRuntime,
    tableRef: DatasetTableRef,
    versionId?: string
  ): Promise<DatasetVersion> {
    if (versionId !== undefined) {
      const snapshotId = parseVersionId(versionId)
      const version = await this.snapshots.getVersionForTableRef(runtime, tableRef, snapshotId)
      if (!version) {
        this.throwNoCommittedVersion(tableRef.datasetId)
      }

      return version
    }

    const latestVersion = await this.snapshots.getLatestVersionForTableRef(runtime, tableRef)
    if (!latestVersion) {
      this.throwNoCommittedVersion(tableRef.datasetId)
    }

    return latestVersion
  }

  private resolveReadColumns(
    datasetId: string,
    schema: DatasetVersion["schema"],
    columns?: readonly string[]
  ): readonly DatasetColumnDefinition[] {
    if (columns === undefined || columns.length === 0) {
      return schema.columns
    }

    const columnsByName = new Map(schema.columns.map((column) => [column.name, column] as const))

    return columns.map((columnName) => {
      const column = columnsByName.get(columnName)
      if (!column) {
        throw new LakeStorageError(
          `[SixbDuckLake] Dataset '${datasetId}' does not have column '${columnName}' at the requested version.`
        )
      }

      return column
    })
  }

  private throwNoCommittedVersion(datasetId: string): never {
    throw new LakeStorageError(
      `[SixbDuckLake] No committed version found for dataset '${datasetId}'.`
    )
  }
}

/** How many rows the version has in each block of row ids. It reads no column of the dataset. */
async function countBlocks(runtime: DuckDbQueryRuntime, relation: string) {
  const blocks = await runtime.query(
    `SELECT source.rowid // ${BLOCK_ROW_IDS} AS block, count(*) AS row_count
      FROM ${relation} GROUP BY block ORDER BY block`
  )

  return blocks.map((block) => ({
    index: getBigIntLike(block, "block"),
    rows: Number(getBigIntLike(block, "row_count")),
  }))
}

/** The version's row ids in a range, in order. Like `countBlocks`, it reads no column. */
async function listRowIds(
  runtime: DuckDbQueryRuntime,
  relation: string,
  range: RowIdRange
): Promise<readonly bigint[]> {
  const rows = await runtime.query(
    `SELECT source.rowid AS row_id FROM ${relation}
      WHERE source.rowid >= ${range.from} AND source.rowid < ${range.to} ORDER BY source.rowid`
  )

  return rows.map((row) => getBigIntLike(row, "row_id"))
}

function pageSql(rows: RowRead, page: RowPage): string {
  return [
    `SELECT ${rows.columnsSql} FROM ${rows.relation}`,
    `WHERE source.rowid >= ${page.from} AND source.rowid < ${page.to}`,
    "ORDER BY source.rowid",
    page.take === undefined ? "" : `LIMIT ${page.take}`,
  ].join(" ")
}

function normalizeRow(
  row: Readonly<Record<string, unknown>>,
  columns: readonly DatasetColumnDefinition[]
): DatasetRow {
  const output: Record<string, unknown> = {}
  for (const column of columns) {
    output[column.name] = normalizeReadValue(row[column.name], column)
  }

  return output
}
