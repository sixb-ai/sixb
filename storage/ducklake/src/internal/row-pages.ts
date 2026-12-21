import { LakeStorageError } from "@sixb/core/lake-storage"

/**
 * Row ids a block covers: the unit a read counts rows by. A DuckDB vector, so that a page of whole
 * blocks reads whole vectors.
 */
export const BLOCK_ROW_IDS = 2_048

/**
 * Rows of a read's first page when nothing tells how wide they are, such as rows DuckLake inlined
 * in its catalog: they tell it before a larger page is read.
 */
export const FIRST_PAGE_ROWS = 64

/** A row group of narrow rows as DuckDB writes it: a larger page decodes no less for each row. */
export const MAX_PAGE_ROWS = 122_880

/** What a page of wide rows holds at most: several row groups (see `row-group-size.ts`). */
const MAX_PAGE_BYTES = 128 * 1024 * 1024

/**
 * Memory a read takes for each byte of its pages, measured with rows of 100 KB: the page read
 * ahead, which DuckDB sorts and keeps, and the page before, which DuckDB keeps while the read turns
 * it into JavaScript objects, which the garbage collector frees some time later.
 */
const READ_BYTES_PER_PAGE_BYTE = 8

/** Past the first page, one row in so many is measured. */
const MEASURED_ROW_INTERVAL = 256

/** How many rows a version has among `BLOCK_ROW_IDS` row ids that follow each other. */
export interface RowBlock {
  /** Its first row id, divided by `BLOCK_ROW_IDS`. */
  readonly index: bigint
  readonly rows: number
}

/** Row ids from `from`, up to the one before `to`. */
export interface RowIdRange {
  readonly from: bigint
  readonly to: bigint
}

/** A range of row ids, and how many of its rows the read wants when it wants fewer. */
export interface RowPage extends RowIdRange {
  readonly take?: number
}

/** Lists the row ids a version has in a range, in order. */
export type RowIdLister = (range: RowIdRange) => Promise<readonly bigint[]>

/**
 * Splits a version into pages, each a range of row ids. Counting the rows of each block first is
 * what lets a page be a range: deleted and rewritten rows leave gaps in the row ids, and a range
 * chosen without them could hold no row, or too many.
 *
 * A page holds whole blocks while they fit. When a block holds more rows than a page may, or the
 * offset falls inside it, a page starts or ends inside the block, at the row id of the row it
 * needs. A full block has every row id it covers; the row ids of another are read once.
 */
export class RowPages {
  private position = 0
  /** Rows of the block at `position` before the next page. */
  private passed: number
  private remaining: number
  /** The version's rows before the next page. */
  private rowsBefore: number
  /** The row ids of the block at `position`, once a page needed them. */
  private rowIds: readonly bigint[] | undefined

  constructor(
    /** In row id order, those without a row left out. */
    private readonly blocks: readonly RowBlock[],
    selection: { readonly offset: number; readonly limit: number | undefined }
  ) {
    let skip = selection.offset
    while ((this.blocks[this.position]?.rows ?? Number.POSITIVE_INFINITY) <= skip) {
      skip -= this.blocks[this.position]!.rows
      this.position++
    }

    this.passed = skip
    this.remaining = selection.limit ?? Number.POSITIVE_INFINITY
    this.rowsBefore = selection.offset
  }

  get ended(): boolean {
    return this.blocks[this.position] === undefined || this.remaining <= 0
  }

  /** Where the next page starts among the version's rows, in row id order. */
  get nextRow(): number {
    return this.rowsBefore
  }

  /** Marks where the next page starts: what it returns takes the pages back there. */
  mark(): () => void {
    const { position, passed, remaining, rowsBefore, rowIds } = this
    return () => {
      this.position = position
      this.passed = passed
      this.remaining = remaining
      this.rowsBefore = rowsBefore
      this.rowIds = rowIds
    }
  }

  /** The next page, of at most `maxRows` rows, or `null` at the end. */
  async next(maxRows: number, rowIdsIn: RowIdLister): Promise<RowPage | null> {
    const first = this.blocks[this.position]
    if (first === undefined || this.remaining <= 0) {
      return null
    }

    const from = await this.rowStart(first, this.passed, rowIdsIn)
    let rows = first.rows - this.passed

    if (rows > maxRows) {
      const to = await this.rowStart(first, this.passed + maxRows, rowIdsIn)
      this.passed += maxRows
      return this.page(from, to, maxRows)
    }

    let last = first
    this.nextBlock()

    for (
      let block = this.blocks[this.position];
      block !== undefined && rows < this.remaining && rows + block.rows <= maxRows;
      block = this.blocks[this.position]
    ) {
      last = block
      rows += block.rows
      this.nextBlock()
    }

    return this.page(from, start(last) + BigInt(BLOCK_ROW_IDS), rows)
  }

  private page(from: bigint, to: bigint, rows: number): RowPage {
    const take = rows > this.remaining ? this.remaining : undefined
    this.remaining -= rows
    this.rowsBefore += rows

    return { from, to, ...(take === undefined ? {} : { take }) }
  }

  private nextBlock(): void {
    this.position++
    this.passed = 0
    this.rowIds = undefined
  }

  /** Where the block's row at `index` starts: after the row before it, and at its row id or before. */
  private async rowStart(block: RowBlock, index: number, rowIdsIn: RowIdLister): Promise<bigint> {
    if (index === 0 || block.rows === BLOCK_ROW_IDS) {
      return start(block) + BigInt(index)
    }

    this.rowIds ??= await rowIdsIn({ from: start(block), to: start(block) + BigInt(BLOCK_ROW_IDS) })
    const rowId = this.rowIds[index]
    if (rowId === undefined || this.rowIds.length !== block.rows) {
      throw new LakeStorageError(
        `[SixbDuckLake] A block of row ids counted ${block.rows} rows, then listed ${this.rowIds.length}.`
      )
    }

    return rowId
  }
}

function start(block: RowBlock): bigint {
  return block.index * BigInt(BLOCK_ROW_IDS)
}

/**
 * What a page may hold: its part of DuckDB's memory, shared by the reads that hold pages at once,
 * and no more than `MAX_PAGE_BYTES`, which is already several row groups.
 */
export function pageBytes(memoryLimitBytes: number, reads: number): number {
  const perRead = memoryLimitBytes / reads
  return Math.min(MAX_PAGE_BYTES, Math.floor(perRead / READ_BYTES_PER_PAGE_BYTE))
}

/**
 * The average width of a read's rows, from some of those it returned: its pages take no less (see
 * `RowBytes`). A row counts the UTF-8 bytes of its JSON: DuckDB holds strings in UTF-8, where a
 * character of an East Asian script takes three bytes.
 */
export class RowWidth {
  private seen = 0
  private measured = 0
  private bytes = 0

  measure(row: Readonly<Record<string, unknown>>): void {
    const seen = this.seen++
    if (seen >= FIRST_PAGE_ROWS && seen % MEASURED_ROW_INTERVAL !== 0) return

    this.measured++
    this.bytes += Buffer.byteLength(JSON.stringify(row))
  }

  /** Bytes a row takes on average, or 0 before any row was measured. */
  get bytesPerRow(): number {
    return this.measured === 0 ? 0 : this.bytes / this.measured
  }
}
