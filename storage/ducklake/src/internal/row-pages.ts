/**
 * Row ids a block covers: the steps a page grows by. A DuckDB vector, so that a page reads whole
 * vectors, and small enough that a page of very wide rows stays small.
 */
export const BLOCK_ROW_IDS = 2_048

/** A row group of narrow rows as DuckDB writes it: a larger page decodes no less for each row. */
const MAX_PAGE_ROWS = 122_880

/** What a page of wide rows may hold: several row groups (see `row-group-size.ts`). */
const MAX_PAGE_BYTES = 128 * 1024 * 1024

/** One row in so many is measured. */
const MEASURED_ROW_INTERVAL = 256

/** How many rows a version has among `BLOCK_ROW_IDS` row ids that follow each other. */
export interface RowBlock {
  /** Its first row id, divided by `BLOCK_ROW_IDS`. */
  readonly index: bigint
  readonly rows: number
}

/** A range of row ids, and the part of its rows the read wants. */
export interface RowPage {
  readonly from: bigint
  /** The row id after the last. */
  readonly to: bigint
  /** Rows of the range before the first one wanted. */
  readonly skip: number
  /** Rows wanted, when the range has more. */
  readonly take?: number
}

/**
 * Splits a version into pages, each a range of row ids. Counting the rows of each block first is
 * what lets a page be a range: deleted and rewritten rows leave gaps in the row ids, and a range
 * chosen without them could hold no row, or too many. It also puts an offset on its page without
 * reading what is before it.
 */
export class RowPages {
  private position = 0
  private skip: number
  private remaining: number

  constructor(
    /** In row id order, those without a row left out. */
    private readonly blocks: readonly RowBlock[],
    selection: { readonly offset: number; readonly limit: number | undefined }
  ) {
    this.skip = selection.offset
    this.remaining = selection.limit ?? Number.POSITIVE_INFINITY
  }

  /** The next page, of at most `maxRows` rows but always at least a block, or `null` at the end. */
  next(maxRows: number): RowPage | null {
    while ((this.blocks[this.position]?.rows ?? Number.POSITIVE_INFINITY) <= this.skip) {
      this.skip -= this.blocks[this.position]!.rows
      this.position++
    }

    const first = this.blocks[this.position]
    if (first === undefined || this.remaining <= 0) {
      return null
    }

    const skip = this.skip
    let last = first
    let rows = first.rows - skip
    this.skip = 0
    this.position++

    for (
      let block = this.blocks[this.position];
      block !== undefined && rows < this.remaining && rows + block.rows <= maxRows;
      block = this.blocks[this.position]
    ) {
      last = block
      rows += block.rows
      this.position++
    }

    const take = rows > this.remaining ? this.remaining : undefined
    this.remaining -= rows

    return {
      from: first.index * BigInt(BLOCK_ROW_IDS),
      to: (last.index + 1n) * BigInt(BLOCK_ROW_IDS),
      skip,
      ...(take === undefined ? {} : { take }),
    }
  }
}

/** The average width of a read's rows, from some of those it returned, which sizes its next page. */
export class RowWidth {
  private seen = 0
  private measured = 0
  private bytes = 0

  measure(row: Readonly<Record<string, unknown>>): void {
    if (this.seen++ % MEASURED_ROW_INTERVAL !== 0) return

    this.measured++
    this.bytes += JSON.stringify(row).length
  }

  pageRows(): number {
    return Math.min(MAX_PAGE_ROWS, Math.floor((MAX_PAGE_BYTES * this.measured) / this.bytes))
  }
}
