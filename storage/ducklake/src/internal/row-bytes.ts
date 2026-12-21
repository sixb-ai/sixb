import { type DuckDbRow, getBigIntLike, getOptionalBigIntLike, getString } from "./duckdb-row"
import { quoteSqlString } from "./sql"

/** Footers kept: about 2 KB each for a file of a few row groups. */
const MAX_FOOTERS = 4_096

/** A version's rows in one block of row ids that come from one file, in row id order. */
export interface RowSegment {
  readonly block: bigint
  /** A Parquet file, or the catalog table of rows DuckLake inlined. */
  readonly file: string
  readonly rows: number
  /** Where the first and the last of these rows are in the file. */
  readonly firstFileRow: number
  readonly lastFileRow: number
}

/** Runs a query on DuckDB. */
export type FooterQuery = (sql: string) => Promise<readonly DuckDbRow[]>

/** A row group as its file's footer describes it. */
interface RowGroup {
  readonly rows: number
  /** Top-level column names, and what each column takes decoded (see `decodedBytes`). */
  readonly columns: readonly string[]
  readonly likely: Float64Array
  /** NaN when its footer cannot say. */
  readonly most: Float64Array
}

/**
 * Footers of the files read so far, by path. A lake's files never change: a footer is read once
 * per process, whichever version or read needs it.
 */
const footers = new Map<string, readonly RowGroup[]>()

/** Rows of the version in one row group, or rows no footer describes. */
interface Run {
  /** The row group, as `file#index`: a row group whose rows span two blocks has two runs. */
  readonly group: string
  readonly rows: number
  /** Rows the row group holds, of this version or not: DuckDB decodes them all. */
  readonly groupRows: number
  /** What a row likely takes, and at most. Unknown for inlined rows, which have no footer. */
  readonly likely: number | undefined
  readonly most: number | undefined
}

/**
 * What a read's rows take, before DuckDB reads them: the answer to "how many of the rows from
 * here fit in a page". It comes from the footers of the files that hold them.
 *
 * A footer tells what a row group's columns take (see `decodedBytes`), not how its rows share it:
 * a page takes whole row groups, each at what it all takes, since a few of its rows can take most
 * of it. Only a row group larger than a page is split, in equal parts by its rows on average.
 *
 * The first page counts what row groups take at most. Later pages count what they likely take, and
 * never less than the width the read measured (see `RowWidth`): rows used unevenly after the rows
 * measured can still exceed it, which the reader recovers from (see `DuckLakeRowReader`).
 */
export class RowBytes {
  /** Where each segment starts among the version's rows. */
  private readonly starts: number[] = []
  private readonly runs = new Map<number, readonly Run[]>()

  constructor(
    private readonly segments: readonly RowSegment[],
    /** The columns the read returns: only theirs count. */
    private readonly columns: ReadonlySet<string>
  ) {
    let start = 0
    for (const segment of segments) {
      this.starts.push(start)
      start += segment.rows
    }
  }

  /**
   * How many of the version's rows from `position` fit in `bytes`, at `measured` bytes a row at
   * least once the read measured some. With nothing to go by, a first page of `probeRows` measures
   * them.
   */
  async rowsWithin(
    position: number,
    bytes: number,
    measured: number,
    options: { readonly maxRows: number; readonly probeRows: number; readonly query: FooterQuery }
  ): Promise<number> {
    await this.readFooters(position, options.maxRows, options.query)

    let rows = 0
    let left = bytes
    for (const run of this.runsFrom(position)) {
      const width = measured === 0 ? (run.most ?? 0) : Math.max(run.likely ?? 0, measured)
      if (width === 0) {
        return rows === 0 ? options.probeRows : rows
      }

      const take = Math.min(run.rows, options.maxRows - rows)
      const groupBytes = run.groupRows * width
      if (groupBytes > left) {
        // It starts the next page, unless it is larger than a page: then it is read in equal
        // parts, by its rows on average.
        if (rows === 0)
          rows = Math.min(take, Math.ceil(run.groupRows / Math.ceil(groupBytes / bytes)))
        break
      }

      rows += take
      left -= groupBytes
      if (take < run.rows) break
    }

    return Math.max(1, rows)
  }

  /** Reads the footers of the files that hold the next `maxRows` rows, those not read yet. */
  private async readFooters(position: number, maxRows: number, query: FooterQuery) {
    const files = new Set<string>()
    for (let index = this.segmentAt(position); index < this.segments.length; index++) {
      if (this.starts[index]! >= position + maxRows) break

      const { file } = this.segments[index]!
      if (file.endsWith(".parquet") && !footers.has(file)) files.add(file)
    }
    if (files.size === 0) return

    const rows = await query(footerSql([...files]))
    for (const [file, rowGroups] of rowGroupsOf(rows)) {
      if (footers.size >= MAX_FOOTERS) footers.delete(footers.keys().next().value!)
      footers.set(file, rowGroups)
    }
  }

  /** The runs from `position`, those of a row group that spans blocks as one. */
  private *runsFrom(position: number): Generator<Run> {
    const first = this.segmentAt(position)
    let skip = position - (this.starts[first] ?? position)
    let pending: Run | undefined

    for (let index = first; index < this.segments.length; index++) {
      for (const run of this.runsOf(index)) {
        const rows = Math.max(0, run.rows - skip)
        skip = Math.max(0, skip - run.rows)

        if (pending?.group === run.group) {
          pending = { ...pending, rows: pending.rows + rows }
          continue
        }

        if (pending !== undefined && pending.rows > 0) yield pending
        pending = { ...run, rows }
      }
    }

    if (pending !== undefined && pending.rows > 0) yield pending
  }

  /** The segment that holds the row at `position`, or the number of segments past the last. */
  private segmentAt(position: number): number {
    let low = 0
    let high = this.segments.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (this.starts[middle]! + this.segments[middle]!.rows <= position) low = middle + 1
      else high = middle
    }

    return low
  }

  /**
   * A segment's rows by row group. Its rows are spread over its file rows evenly: the rows a row
   * group holds among them are in proportion to the file rows it covers.
   */
  private runsOf(index: number): readonly Run[] {
    const cached = this.runs.get(index)
    if (cached !== undefined) return cached

    const segment = this.segments[index]!
    const rowGroups = footers.get(segment.file)
    const unknown = (rows: number): Run => ({
      group: `${segment.file}@${index}`,
      rows,
      groupRows: rows,
      likely: undefined,
      most: undefined,
    })
    if (rowGroups === undefined) {
      return [unknown(segment.rows)]
    }

    const span = segment.lastFileRow - segment.firstFileRow + 1
    const rowsBefore = (fileRow: number) => {
      const within = Math.min(Math.max(fileRow, segment.firstFileRow), segment.lastFileRow + 1)
      return Math.round((segment.rows * (within - segment.firstFileRow)) / span)
    }

    const runs: Run[] = []
    let firstRow = 0
    let covered = 0
    for (const [group, rowGroup] of rowGroups.entries()) {
      const rows = rowsBefore(firstRow + rowGroup.rows) - rowsBefore(firstRow)
      if (rows > 0) {
        runs.push({
          group: `${segment.file}#${group}`,
          rows,
          groupRows: rowGroup.rows,
          likely: this.width(rowGroup, rowGroup.likely),
          most: this.width(rowGroup, rowGroup.most),
        })
      }

      firstRow += rowGroup.rows
      covered += rows
    }

    // Rows past the row groups of the footer: none, unless the file is not the one read.
    if (covered < segment.rows) {
      runs.push(unknown(segment.rows - covered))
    }

    this.runs.set(index, runs)
    return runs
  }

  /** What a row of the row group takes, of the columns read, or `undefined` if its footer cannot say. */
  private width(rowGroup: RowGroup, columnBytes: Float64Array): number | undefined {
    // A column renamed since the file was written has its old name there: count every column.
    const byName = [...this.columns].every((name) => rowGroup.columns.includes(name))

    let bytes = 0
    for (let column = 0; column < rowGroup.columns.length; column++) {
      if (byName && !this.columns.has(rowGroup.columns[column]!)) continue
      bytes += columnBytes[column]!
    }

    return Number.isNaN(bytes) ? undefined : bytes / rowGroup.rows
  }
}

/** The row groups of files, with what each column takes. It reads their footers, not their rows. */
function footerSql(files: readonly string[]): string {
  return `
    SELECT
      file_name,
      row_group_id,
      row_group_num_rows,
      path_in_schema,
      total_uncompressed_size,
      dictionary_page_offset IS NOT NULL AS dictionary,
      coalesce(data_page_offset - dictionary_page_offset, 0) AS dictionary_bytes,
      num_values,
      stats_null_count,
      stats_distinct_count
    FROM parquet_metadata([${files.map(quoteSqlString).join(", ")}])
    WHERE NOT starts_with(path_in_schema, '_ducklake_internal')
    ORDER BY file_name, row_group_id, column_id
  `
}

function rowGroupsOf(rows: readonly DuckDbRow[]): Map<string, readonly RowGroup[]> {
  const chunks = new Map<string, Map<bigint, DuckDbRow[]>>()
  for (const row of rows) {
    const file = getString(row, "file_name")
    const byRowGroup = chunks.get(file) ?? new Map<bigint, DuckDbRow[]>()
    chunks.set(file, byRowGroup)

    const id = getBigIntLike(row, "row_group_id")
    const columns = byRowGroup.get(id) ?? []
    byRowGroup.set(id, columns)
    columns.push(row)
  }

  const files = new Map<string, readonly RowGroup[]>()
  for (const [file, byRowGroup] of chunks) {
    files.set(
      file,
      [...byRowGroup.values()].map((columns) => {
        const decoded = columns.map(decodedBytes)

        return {
          rows: Number(getBigIntLike(columns[0]!, "row_group_num_rows")),
          columns: columns.map((column) => getString(column, "path_in_schema").split(", ")[0]!),
          likely: Float64Array.from(decoded, ({ likely }) => likely),
          most: Float64Array.from(decoded, ({ most }) => most),
        }
      })
    )
  }

  return files
}

/**
 * What a column chunk takes decoded: `likely`, and at `most`.
 *
 * Uncompressed, a chunk written with a dictionary holds each of its distinct values once, then an
 * index for each value, which DuckDB packs by 256 behind a byte, and a bit for each null: what is
 * left beyond those is the dictionary, which takes no less than it does on disk. The footer does
 * not say how often each value is used: likely, evenly, which is exact for values used in turn. At
 * most, every row holds the longest value the dictionary can, the others taking only their 4-byte
 * lengths. A dictionary chunk without its distinct count takes at most what the footer cannot say.
 */
function decodedBytes(chunk: DuckDbRow): { readonly likely: number; readonly most: number } {
  const uncompressed = Number(getBigIntLike(chunk, "total_uncompressed_size"))
  if (chunk.dictionary !== true) {
    return { likely: uncompressed, most: uncompressed }
  }

  const distinctCount = getOptionalBigIntLike(chunk, "stats_distinct_count")
  if (distinctCount === undefined) {
    return { likely: uncompressed, most: Number.NaN }
  }

  const distinct = Number(distinctCount)
  if (distinct === 0) {
    return { likely: uncompressed, most: uncompressed }
  }

  const nulls = Number(getOptionalBigIntLike(chunk, "stats_null_count") ?? 0n)
  const values = Number(getBigIntLike(chunk, "num_values")) - nulls
  const indices = Math.ceil((values * Math.ceil(Math.log2(distinct))) / 8) + Math.ceil(values / 256)
  const nullBits = nulls > 0 ? Math.ceil((values + nulls) / 8) : 0
  const stored = Number(getBigIntLike(chunk, "dictionary_bytes"))
  const dictionary = Math.max(stored, uncompressed - indices - nullBits)

  const likely = Math.max(uncompressed, (values * dictionary) / distinct)
  const longest = dictionary - 4 * (distinct - 1)
  return { likely, most: Math.max(likely, values * longest) }
}
