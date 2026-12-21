import { type DuckDbRow, getBigIntLike, getString } from "./duckdb-row"
import { ROW_GROUP_BYTES, ROW_GROUP_ROWS } from "./row-group-size"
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
  /** Its file ends with it: it may have ended there, not at its bytes. */
  readonly last: boolean
  /** Top-level column names, and what each column takes uncompressed. */
  readonly columns: readonly string[]
  readonly bytes: Float64Array
  /** Columns written with a dictionary, whose uncompressed size counts a repeated value once. */
  readonly dictionary: Uint8Array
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
  /** What a row takes. Unknown for inlined rows, which have no footer. */
  readonly width: number | undefined
}

/**
 * What a read's rows take, before DuckDB reads them: the answer to "how many of the rows from
 * here fit in a page". It comes from the footers of the files that hold them, and is never less
 * than the width the read measured so far (see `RowWidth`).
 *
 * A footer tells what a row group's columns take uncompressed, not how its rows share it: a page
 * takes whole row groups, each at what it all takes, since a few of its rows can take most of it.
 * Only a row group larger than a page is split, by its rows on average.
 *
 * That size counts a value a dictionary repeats only once. But the lake ends a row group once its
 * decoded rows reach `ROW_GROUP_BYTES` (see `row-group-size.ts`): one with a dictionary that ended
 * before `ROW_GROUP_ROWS`, and before its file did, is taken to hold that much. A file's last row
 * group, at most `ROW_GROUP_BYTES` too, can still undercount a repeated value, which the measured
 * width then catches.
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
   * least. With nothing to go by, a first page of `probeRows` measures them.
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
      const width = Math.max(run.width ?? 0, measured)
      if (width === 0) {
        return rows === 0 ? options.probeRows : rows
      }

      const take = Math.min(run.rows, options.maxRows - rows)
      const groupBytes = run.groupRows * width
      if (groupBytes > left) {
        if (rows === 0) rows = Math.min(take, Math.floor(left / width))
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
      width: undefined,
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
          width: this.width(rowGroup),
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

  /** What a row of the row group takes, of the columns read. */
  private width(rowGroup: RowGroup): number {
    // A column renamed since the file was written has its old name there: count every column.
    const byName = [...this.columns].every((name) => rowGroup.columns.includes(name))

    let bytes = 0
    let all = 0
    let readsDictionary = false
    for (let column = 0; column < rowGroup.columns.length; column++) {
      all += rowGroup.bytes[column]!
      if (byName && !this.columns.has(rowGroup.columns[column]!)) continue

      bytes += rowGroup.bytes[column]!
      readsDictionary ||= rowGroup.dictionary[column] === 1
    }

    const endedAtItsBytes = !rowGroup.last && rowGroup.rows < ROW_GROUP_ROWS
    if (endedAtItsBytes && readsDictionary) {
      bytes += Math.max(0, ROW_GROUP_BYTES - all)
    }

    return bytes / rowGroup.rows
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
      dictionary_page_offset IS NOT NULL AS dictionary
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
    const groups = [...byRowGroup.values()]
    files.set(
      file,
      groups.map((columns, index) => ({
        rows: Number(getBigIntLike(columns[0]!, "row_group_num_rows")),
        last: index === groups.length - 1,
        columns: columns.map((column) => getString(column, "path_in_schema").split(", ")[0]!),
        bytes: Float64Array.from(columns, (column) =>
          Number(getBigIntLike(column, "total_uncompressed_size"))
        ),
        dictionary: Uint8Array.from(columns, (column) => (column.dictionary === true ? 1 : 0)),
      }))
    )
  }

  return files
}
