import type { DatasetColumnDefinition, DatasetRow } from "@sixb/core"
import type { DatasetVersion, ReadDatasetRowsInput } from "@sixb/core/lake-storage"
import { LakeStorageError } from "@sixb/core/lake-storage"
import type { DuckLakeStorageOptions } from "../types"
import { getBigIntLike, getString } from "./duckdb-row"
import type { DuckDbRows } from "./duckdb-rows"
import type { DuckDbQueryRuntime, DuckDbRuntime } from "./duckdb-runtime"
import type { DuckLakeConnectionManager } from "./ducklake-connection-manager"
import { type DatasetTableRef, resolveDatasetTableRef } from "./ducklake-dataset-table-ref"
import type { DuckLakeSnapshotReader } from "./ducklake-snapshot-reader"
import { memoryLimitMb } from "./lake-limits"
import { type FooterQuery, RowBytes, type RowSegment } from "./row-bytes"
import {
  BLOCK_ROW_IDS,
  FIRST_PAGE_ROWS,
  MAX_PAGE_ROWS,
  pageBytes,
  type RowBlock,
  type RowIdRange,
  type RowPage,
  RowPages,
  RowWidth,
} from "./row-pages"
import { normalizeReadValue } from "./schema"
import { qualifiedTableName, quoteIdentifier } from "./sql"
import { parseVersionId } from "./versions"

/** Columns DuckDB adds to a DuckLake table, which a dataset's column of the same name hides. */
const VIRTUAL_COLUMNS = new Set(["rowid", "filename", "file_row_number"])

interface RowRead {
  readonly datasetId: string
  readonly signal: AbortSignal
  readonly columns: readonly DatasetColumnDefinition[]
  readonly columnsSql: string
  readonly relation: string
  readonly pages: RowPages
  readonly bytes: RowBytes
  /** Where a page DuckDB had no memory for ends, and how many rows a page takes up to there. */
  fitted?: { readonly until: number; readonly rows: number }
}

/**
 * Reads dataset rows from DuckLake snapshots, in row id order, which no later compaction changes.
 *
 * A read is a series of pages. Each is a query of its own over a range of row ids, which opens only
 * the files and row groups that hold them. Between two pages the read has no transaction open and
 * no catalog connection: a consumer can take its time, or write to the lake. DuckDB fetches a page
 * while the consumer works through the one before, so a read holds two at most, whatever the size
 * of the dataset. Pages are sized to fit, together, in DuckDB's memory for one operation, or for
 * one read when more reads are open than operations run. A page larger than its estimate is read
 * again in halves (see `readPage`).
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

            ahead ??= this.fetchAhead(rows, width.bytesPerRow)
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

      const segments = await countSegments(runtime, source.relation)
      const rows: RowRead = {
        datasetId: tableRef.datasetId,
        signal,
        columns,
        columnsSql: columns.map(({ name }) => source.columnSql(name)).join(", "),
        relation: source.relation,
        pages: new RowPages(blocksOf(segments), {
          offset: Math.max(0, Math.trunc(input.offset ?? 0)),
          limit: input.limit === undefined ? undefined : Math.max(0, Math.trunc(input.limit)),
        }),
        bytes: new RowBytes(segments, new Set(columns.map(({ name }) => name))),
      }

      const maxRows = await this.pageRows(rows, 0, (sql) => runtime.query(sql))
      return { rows, first: await this.readPage(rows, maxRows, (work) => work(runtime)) }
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

  /** Rows of the next page: what its rows take, by their files' footers and the width measured. */
  private pageRows(rows: RowRead, measured: number, query: FooterQuery): Promise<number> {
    return rows.bytes.rowsWithin(rows.pages.nextRow, this.pageBytes(), measured, {
      maxRows: MAX_PAGE_ROWS,
      probeRows: FIRST_PAGE_ROWS,
      query,
    })
  }

  private fetchAhead(rows: RowRead, measured: number): Promise<DuckDbRows | null> {
    if (rows.pages.ended) {
      return Promise.resolve(null)
    }

    // A lease runs its work again when it loses its connection: taking the page is left out of it.
    const fetched = (async () => {
      const maxRows = await this.pageRows(rows, measured, (sql) =>
        this.connections.withAttachedRuntime((runtime) => runtime.query(sql))
      )
      return this.readPage(rows, maxRows, (work) => this.connections.withAttachedRuntime(work))
    })()
    // The reader sees a failure once it is done with the page before.
    fetched.catch(() => {})
    return fetched
  }

  /**
   * Takes the next page, of at most `maxRows` rows, and reads it. A page DuckDB has no memory for
   * is taken again at half its rows, down to one as long as its row group fits, and the rest of its
   * rows at the size that fit. None of them reached the consumer: DuckDB materializes a page before
   * the read hands out its first row.
   */
  private async readPage(
    rows: RowRead,
    maxRows: number,
    lease: <T>(work: (runtime: DuckDbRuntime) => Promise<T>) => Promise<T>
  ): Promise<DuckDbRows | null> {
    const { fitted } = rows
    const within = fitted !== undefined && rows.pages.nextRow < fitted.until
    for (let pageRows = within ? Math.min(maxRows, fitted.rows) : maxRows; ; ) {
      const rowsBefore = rows.pages.nextRow
      const rewind = rows.pages.mark()
      const page = await rows.pages.next(pageRows, (range) =>
        lease((runtime) => listRowIds(runtime, rows.relation, range))
      )
      if (page === null) {
        return null
      }

      try {
        return await lease((runtime) => runtime.queryRows(pageSql(rows, page)))
      } catch (error) {
        if (!isOutOfMemory(error)) throw error
        rows.signal.throwIfAborted()

        // What it took, which its rows asked for bound: each page taken again is smaller.
        const taken = Math.min(pageRows, rows.pages.nextRow - rowsBefore)
        if (taken === 1) {
          throw new LakeStorageError(
            `[SixbDuckLake] Dataset '${rows.datasetId}': row id ${page.from} does not fit in ` +
              "DuckDB's memory, even read alone, since DuckDB decodes its whole row group. Raise " +
              "DuckDB's memory_limit, or run fewer operations beside the read.",
            { cause: error }
          )
        }

        rewind()
        pageRows = Math.ceil(taken / 2)
        rows.fitted = {
          until: Math.max(rows.fitted?.until ?? 0, rowsBefore + taken),
          rows: pageRows,
        }
      }
    }
  }

  /**
   * The version's table as `source`, whose `rowid` is DuckLake's row id, and whose `filename` and
   * `file_row_number` say where a row is. A dataset's own column of one of these names would hide
   * it: that column is read under another name.
   */
  private async rowSource(
    runtime: DuckDbQueryRuntime,
    tableRef: DatasetTableRef,
    version: DatasetVersion
  ): Promise<{ readonly relation: string; readonly columnSql: (name: string) => string }> {
    const table = qualifiedTableName(this.options, tableRef.tableName)
    const at = `AT (VERSION => ${parseVersionId(version.versionId)})`
    const isVirtual = (name: string) => VIRTUAL_COLUMNS.has(name.toLowerCase())

    if (!version.schema.columns.some(({ name }) => isVirtual(name))) {
      return {
        relation: `${table} AS source ${at}`,
        columnSql: (name) => `source.${quoteIdentifier(name)}`,
      }
    }

    // An alias names the table's columns by position, which the schema's order may not be.
    const described = await runtime.query(`DESCRIBE SELECT * FROM ${table} ${at}`)
    const names = described.map((row) => getString(row, "column_name"))
    const taken = new Set(names.map((name) => name.toLowerCase()))
    const renamed = new Map<string, string>()
    for (const name of names.filter(isVirtual)) {
      let alias = `${name.toLowerCase()}_column`
      while (taken.has(alias)) alias += "_"
      taken.add(alias)
      renamed.set(name, alias)
    }

    const aliases = names.map((name) => quoteIdentifier(renamed.get(name) ?? name)).join(", ")
    return {
      relation: `${table} AS source(${aliases}) ${at}`,
      columnSql: (name) => {
        const alias = renamed.get(name)
        return alias === undefined
          ? `source.${quoteIdentifier(name)}`
          : `source.${quoteIdentifier(alias)} AS ${quoteIdentifier(name)}`
      },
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

/**
 * The version's rows by block of row ids and by the file that holds them, in row id order. It reads
 * no column of the dataset: only DuckLake's row ids, and DuckDB's file names and positions. It
 * groups by position: DuckDB takes a name in GROUP BY for the dataset's own column before the alias.
 */
async function countSegments(
  runtime: DuckDbQueryRuntime,
  relation: string
): Promise<readonly RowSegment[]> {
  const segments = await runtime.query(
    `SELECT
        source.rowid // ${BLOCK_ROW_IDS} AS block,
        source.filename AS file,
        count(*) AS row_count,
        min(source.rowid) AS first_row_id,
        min(source.file_row_number) AS first_file_row,
        max(source.file_row_number) AS last_file_row
      FROM ${relation}
      GROUP BY 1, 2
      ORDER BY 1, 4`
  )

  return segments.map((segment) => ({
    block: getBigIntLike(segment, "block"),
    file: getString(segment, "file"),
    rows: Number(getBigIntLike(segment, "row_count")),
    firstFileRow: Number(getBigIntLike(segment, "first_file_row")),
    lastFileRow: Number(getBigIntLike(segment, "last_file_row")),
  }))
}

function blocksOf(segments: readonly RowSegment[]): RowBlock[] {
  const blocks: RowBlock[] = []
  for (const segment of segments) {
    const last = blocks.at(-1)
    if (last?.index === segment.block) {
      blocks[blocks.length - 1] = { index: last.index, rows: last.rows + segment.rows }
    } else {
      blocks.push({ index: segment.block, rows: segment.rows })
    }
  }

  return blocks
}

/** The version's row ids in a range, in order. Like `countSegments`, it reads no column. */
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

function isOutOfMemory(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("Out of Memory Error")
}
