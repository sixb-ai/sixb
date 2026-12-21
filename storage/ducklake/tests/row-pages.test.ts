import { describe, expect, test } from "bun:test"
import { RowBytes } from "../src/internal/row-bytes"
import {
  BLOCK_ROW_IDS,
  FIRST_PAGE_ROWS,
  MAX_PAGE_ROWS,
  pageBytes,
  type RowIdRange,
  RowPages,
  RowWidth,
} from "../src/internal/row-pages"

/** Full blocks, but for those given another count. */
const blocks = (...counts: readonly (readonly [index: number, rows: number])[]) =>
  counts.map(([index, rows]) => ({ index: BigInt(index), rows }))

const all = { offset: 0, limit: undefined }

/** A version whose blocks hold every other row id, and the ranges a read listed. */
function everyOtherRowId() {
  const listed: RowIdRange[] = []
  const rowIdsIn = async (range: RowIdRange) => {
    listed.push(range)
    const rowIds: bigint[] = []
    for (let rowId = range.from; rowId < range.to; rowId += 2n) rowIds.push(rowId)
    return rowIds
  }

  return { listed, rowIdsIn }
}

/** For blocks that are full: listing their row ids is never needed. */
const unlisted = async (): Promise<never> => {
  throw new Error("listed the row ids of a full block")
}

describe("row pages", () => {
  test("gather blocks up to the size asked, over the gaps deleted rows leave", async () => {
    const pages = new RowPages(blocks([0, 2_048], [1, 100], [50, 1_900], [9_000_000_000, 100]), all)

    expect(await pages.next(4_096, unlisted)).toEqual({ from: 0n, to: 51n * 2_048n })
    expect(await pages.next(4_096, unlisted)).toEqual({
      from: 9_000_000_000n * 2_048n,
      to: 9_000_000_001n * 2_048n,
    })
    expect(await pages.next(4_096, unlisted)).toBeNull()
    expect(pages.ended).toBe(true)
  })

  test("end inside a full block at the row id the count gives", async () => {
    const pages = new RowPages(blocks([0, 2_048], [1, 2_048]), all)

    expect(await pages.next(64, unlisted)).toEqual({ from: 0n, to: 64n })
    expect(await pages.next(1_000, unlisted)).toEqual({ from: 64n, to: 1_064n })
    // The rest of the block, and the next one whole.
    expect(await pages.next(5_000, unlisted)).toEqual({ from: 1_064n, to: 4_096n })
    expect(await pages.next(5_000, unlisted)).toBeNull()
  })

  test("end inside a block with gaps at the row id it lists, once for the block", async () => {
    // Red check: return `start(block) + BigInt(index)` for every block in rowStart; the first page
    // then ends at row id 64 and holds 32 rows, not 64.
    const { listed, rowIdsIn } = everyOtherRowId()
    const pages = new RowPages(blocks([0, 1_024], [1, 1_024]), all)

    expect(await pages.next(64, rowIdsIn)).toEqual({ from: 0n, to: 128n })
    expect(await pages.next(500, rowIdsIn)).toEqual({ from: 128n, to: 1_128n })
    expect(await pages.next(500, rowIdsIn)).toEqual({ from: 1_128n, to: 2_048n })
    expect(await pages.next(2_000, rowIdsIn)).toEqual({ from: 2_048n, to: 4_096n })
    expect(listed).toEqual([{ from: 0n, to: 2_048n }])
  })

  test("start at the row an offset falls on, and end at the one a limit falls in", async () => {
    const full = new RowPages(blocks([0, 2_048], [1, 2_048], [2, 2_048]), {
      offset: 2_548,
      limit: 1_600,
    })
    expect(await full.next(10_000, unlisted)).toEqual({ from: 2_548n, to: 6_144n, take: 1_600 })
    expect(await full.next(10_000, unlisted)).toBeNull()

    const { listed, rowIdsIn } = everyOtherRowId()
    const gaps = new RowPages(blocks([0, 1_024], [1, 1_024], [2, 1_024]), {
      offset: 1_250,
      limit: 1_500,
    })
    expect(await gaps.next(1_000, rowIdsIn)).toEqual({ from: 2_500n, to: 4_096n })
    expect(await gaps.next(5_000, rowIdsIn)).toEqual({ from: 4_096n, to: 6_144n, take: 702 })
    expect(await gaps.next(5_000, rowIdsIn)).toBeNull()
    expect(listed).toEqual([{ from: 2_048n, to: 4_096n }])
  })

  test("take a page again from where they were marked, with fewer rows", async () => {
    // Red check: leave \`remaining\` out of what mark restores; the rows of the page taken back
    // then still count against the limit, and the last page takes 302 rows, not 1,100.
    const { rowIdsIn } = everyOtherRowId()
    const pages = new RowPages(blocks([0, 1_024], [1, 1_024], [2, 1_024]), {
      offset: 1_250,
      limit: 1_500,
    })

    const rewind = pages.mark()
    expect(await pages.next(1_000, rowIdsIn)).toEqual({ from: 2_500n, to: 4_096n })
    rewind()
    expect(pages.nextRow).toBe(1_250)

    expect(await pages.next(400, rowIdsIn)).toEqual({ from: 2_500n, to: 3_300n })
    expect(await pages.next(5_000, rowIdsIn)).toEqual({ from: 3_300n, to: 6_144n, take: 1_100 })
    expect(await pages.next(5_000, rowIdsIn)).toBeNull()
  })

  test("are none past the last row, or for a limit of 0", async () => {
    const rows = blocks([0, 1_000], [1, 1_000])

    expect(await new RowPages([], all).next(5_000, unlisted)).toBeNull()
    expect(new RowPages(rows, { offset: 2_000, limit: undefined }).ended).toBe(true)
    expect(await new RowPages(rows, { offset: 0, limit: 0 }).next(5_000, unlisted)).toBeNull()
    expect(await new RowPages(rows, { offset: 1_000, limit: 1_000 }).next(5_000, unlisted)).toEqual(
      { from: BigInt(BLOCK_ROW_IDS), to: BigInt(2 * BLOCK_ROW_IDS) }
    )
  })
})

describe("row width", () => {
  const MiB = 1024 * 1024

  test("give a page its part of the memory of the reads open at once, up to 128 MiB", () => {
    expect(pageBytes(8_192 * MiB, 4)).toBe(128 * MiB)
    expect(pageBytes(1_024 * MiB, 4)).toBe(32 * MiB)
    expect(pageBytes(512 * MiB, 1)).toBe(64 * MiB)
  })

  /** Rows of a page of `bytes`, for rows no footer describes, such as rows DuckLake inlined. */
  const pageRows = (width: RowWidth, bytes: number) =>
    new RowBytes(
      [
        {
          block: 0n,
          file: "ducklake_inlined_data_1_1",
          rows: 1e6,
          firstFileRow: 0,
          lastFileRow: 1e6,
        },
      ],
      new Set(["text"])
    ).rowsWithin(0, bytes, width.bytesPerRow, {
      maxRows: MAX_PAGE_ROWS,
      probeRows: FIRST_PAGE_ROWS,
      query: async () => [],
    })

  test("measure the rows first when nothing tells how wide they are", async () => {
    expect(await pageRows(new RowWidth(), 128 * MiB)).toBe(FIRST_PAGE_ROWS)
  })

  test("take fewer rows the wider they are, and the less memory pages have", async () => {
    // Red check: return MAX_PAGE_ROWS from rowsWithin; a page of 1 MiB rows then holds 120 GiB.
    const rowsOf = (characters: number, bytes = 128 * MiB) => {
      const width = new RowWidth()
      for (let row = 0; row < 1_000; row++) width.measure({ text: "x".repeat(characters) })
      return pageRows(width, bytes)
    }

    expect(await rowsOf(10)).toBe(122_880)
    expect(await rowsOf(10, 16 * MiB)).toBe(122_880)
    expect(await rowsOf(10_000)).toBeGreaterThan(13_000)
    expect(await rowsOf(10_000)).toBeLessThan(13_500)
    expect(await rowsOf(1024 * 1024)).toBe(128)
    expect(await rowsOf(1024 * 1024, 32 * MiB)).toBe(32)
    expect(await rowsOf(2 * MiB, MiB)).toBe(1)
  })

  test("count a row's width in UTF-8 bytes", async () => {
    // Red check: count JSON.stringify(row).length, which counts each of these characters once and
    // gives the second read pages three times too large.
    const rowsOf = (character: string) => {
      const width = new RowWidth()
      for (let row = 0; row < 64; row++) width.measure({ text: character.repeat(MiB) })
      return pageRows(width, 128 * MiB)
    }

    expect(await rowsOf("x")).toBe(128)
    expect(await rowsOf("日")).toBe(43)
  })

  test("measure every row of the first page", async () => {
    // Red check: measure one row in 256 from the first; the wide rows after the first are then
    // never seen, and the next page holds 122,880 of them.
    const width = new RowWidth()
    width.measure({ text: "" })
    for (let row = 1; row < 64; row++) width.measure({ text: "x".repeat(1024 * 1024) })

    expect(await pageRows(width, 128 * MiB)).toBeLessThan(140)
  })
})

describe("row bytes", () => {
  const MiB = 1024 * 1024
  let files = 0

  /**
   * A file of row groups, each `[rows, bytes of each column]`, under a name no other test has. Its
   * dictionary columns have their distinct values and nulls, or no distinct count (`null`), and
   * what their dictionary page takes on disk.
   */
  function file(
    columns: readonly string[],
    rowGroups: readonly (readonly [rows: number, bytes: readonly number[]])[],
    dictionary: Readonly<
      Record<
        string,
        { readonly distinct: number | null; readonly nulls?: number; readonly stored?: number }
      >
    > = {}
  ) {
    const name = `s3://lake/row-bytes-${files++}.parquet`
    const rows = rowGroups.flatMap(([rowCount, bytes], rowGroup) =>
      columns.map((column, index) => ({
        file_name: name,
        row_group_id: BigInt(rowGroup),
        row_group_num_rows: BigInt(rowCount),
        path_in_schema: column,
        total_uncompressed_size: BigInt(bytes[index]!),
        dictionary: dictionary[column] !== undefined,
        dictionary_bytes: BigInt(dictionary[column]?.stored ?? 0),
        num_values: BigInt(rowCount),
        stats_null_count: BigInt(dictionary[column]?.nulls ?? 0),
        stats_distinct_count:
          dictionary[column]?.distinct == null ? null : BigInt(dictionary[column].distinct),
      }))
    )

    return { name, rows }
  }

  /** A reader of the files' footers, which counts its queries. */
  function footers(...read: ReturnType<typeof file>[]) {
    const queries: string[] = []
    const query = async (sql: string) => {
      queries.push(sql)
      return read.filter(({ name }) => sql.includes(name)).flatMap(({ rows }) => rows)
    }

    return { queries, query }
  }

  const within = (
    bytes: RowBytes,
    position: number,
    pageBytes: number,
    query: (sql: string) => Promise<readonly Record<string, unknown>[]>,
    measured = 0
  ) =>
    bytes.rowsWithin(position, pageBytes, measured, {
      maxRows: MAX_PAGE_ROWS,
      probeRows: FIRST_PAGE_ROWS,
      query,
    })

  test("size a page from the row groups that hold its rows, whole", async () => {
    // Red check: give every row of a file the width of its rows on average; the first page then
    // takes 700 rows, and the page after them 64 MiB of wide ones.
    const skewed = file(
      ["id", "body"],
      [
        [1_000, [8_000, 0]],
        [200, [1_600, 32 * MiB]],
        [200, [1_600, 32 * MiB]],
      ]
    )
    const { query } = footers(skewed)
    const bytes = new RowBytes(
      [{ block: 0n, file: skewed.name, rows: 1_400, firstFileRow: 0, lastFileRow: 1_399 }],
      new Set(["id", "body"])
    )

    // The next row group is larger than what is left: it starts the next page.
    expect(await within(bytes, 0, 32 * MiB, query)).toBe(1_000)
    // One larger than a page: in equal parts, by its rows on average.
    expect(await within(bytes, 1_000, 32 * MiB, query)).toBe(100)
    expect(await within(bytes, 1_100, 32 * MiB, query)).toBe(100)
    expect(await within(bytes, 1_199, 32 * MiB, query)).toBe(1)
    expect(await within(bytes, 1_200, 64 * MiB, query)).toBe(200)
  })

  test("read a footer once, and only for the files of the next rows", async () => {
    const first = file(["id"], [[100_000, [800_000]]])
    const later = file(["id"], [[100_000, [800_000]]])
    const beyond = file(["id"], [[100_000, [800_000]]])
    const { queries, query } = footers(first, later, beyond)
    const bytes = new RowBytes(
      [first, later, beyond].map(({ name }, block) => ({
        block: BigInt(block),
        file: name,
        rows: 100_000,
        firstFileRow: 0,
        lastFileRow: 99_999,
      })),
      new Set(["id"])
    )

    expect(await within(bytes, 0, 128 * MiB, query)).toBe(MAX_PAGE_ROWS)
    expect(await within(bytes, MAX_PAGE_ROWS, 128 * MiB, query)).toBe(MAX_PAGE_ROWS)
    expect(queries.length).toBe(2)
    expect(queries[0]).toContain(first.name)
    expect(queries[0]).toContain(later.name)
    expect(queries[0]).not.toContain(beyond.name)
    expect(queries[1]).not.toContain(first.name)
  })

  test("map rows that are a part of their file through their file rows", async () => {
    // A compacted file holds the rows of several blocks, and the version only some of them.
    const compacted = file(
      ["body"],
      [
        [4_096, [4_096]],
        [100, [32 * MiB]],
      ]
    )
    const { query } = footers(compacted)
    const segment = { file: compacted.name, firstFileRow: 4_096, lastFileRow: 4_195 }
    const bytes = new RowBytes(
      [
        { ...segment, block: 7n, rows: 50, lastFileRow: 4_145 },
        { ...segment, block: 8n, rows: 50, firstFileRow: 4_146 },
      ],
      new Set(["body"])
    )

    expect(await within(bytes, 0, 16 * MiB, query)).toBe(50)
    expect(await within(bytes, 25, 16 * MiB, query)).toBe(50)
    // A row group counts once, whichever blocks its rows are in.
    expect(await within(bytes, 0, 33 * MiB, query)).toBe(100)
  })

  test("count only the columns the read returns", async () => {
    const wide = file(["id", "body"], [[1_000, [8_000, 30 * MiB]]])
    const { query } = footers(wide)
    const segments = [
      { block: 0n, file: wide.name, rows: 1_000, firstFileRow: 0, lastFileRow: 999 },
    ]

    expect(await within(new RowBytes(segments, new Set(["id"])), 0, MiB, query)).toBe(1_000)
    expect(await within(new RowBytes(segments, new Set(["body"])), 0, MiB, query)).toBe(34)
    // A column renamed since: the file has its old name.
    expect(await within(new RowBytes(segments, new Set(["text"])), 0, MiB, query)).toBe(33)
  })

  test("count a value a dictionary holds once for every row it is on", async () => {
    // Red check: in decodedBytes, return a dictionary chunk's uncompressed size; the first page
    // below then takes 250 rows of 100 KB, 25 MB once decoded.
    const one = file(["body"], [[250, [102_438]]], { body: { distinct: 1 } })
    const { query } = footers(one)
    const bytes = new RowBytes(
      [{ block: 0n, file: one.name, rows: 250, firstFileRow: 0, lastFileRow: 249 }],
      new Set(["body"])
    )

    expect(await within(bytes, 0, 8 * MiB, query)).toBe(63)
  })

  test("size the first page from a dictionary's longest value, and later ones from its use", async () => {
    // Red check: in rowsWithin, count what row groups likely take on the first page too; a 3,000 B
    // value on 19 rows in 20, beside 50 short codes, then counts 73 B a row, and the first page
    // takes 12,288 rows, 35 MB once decoded.
    const skewed = file(["note"], [[12_288, [13_008]]], { note: { distinct: 51, stored: 397 } })
    // Four values on 873 rows, as compaction wrote them: 89 MB once decoded.
    const four = file(["body"], [[873, [409_660]]], { body: { distinct: 4 } })
    const { query } = footers(skewed, four)
    const rowsOf = (written: typeof skewed, rows: number) =>
      new RowBytes(
        [{ block: 0n, file: written.name, rows, firstFileRow: 0, lastFileRow: rows - 1 }],
        new Set(["note", "body"])
      )

    // Every row at the longest value the dictionary can hold.
    expect(await within(rowsOf(skewed, 12_288), 0, 32 * MiB, query)).toBe(6_144)
    expect(await within(rowsOf(four, 873), 0, 8 * MiB, query)).toBe(21)
    // Once rows were measured, the values used evenly, and no less than the rows measured.
    expect(await within(rowsOf(skewed, 12_288), 0, 32 * MiB, query, 10)).toBe(12_288)
    expect(await within(rowsOf(skewed, 12_288), 0, 32 * MiB, query, 3_000)).toBe(6_144)
  })

  test("take a dictionary to hold no less than it stores", async () => {
    // Red check: in decodedBytes, leave out what the dictionary stores. Its indices, which run
    // lengths shorten, then seem to take the whole chunk, and the first page all of its rows. Its
    // longest value may take 4,690 B: the page takes a ninth of them.
    const runs = file(["body"], [[122_880, [163_684]]], {
      body: { distinct: 1_231, stored: 9_610 },
    })
    const { query } = footers(runs)
    const bytes = new RowBytes(
      [{ block: 0n, file: runs.name, rows: 122_880, firstFileRow: 0, lastFileRow: 122_879 }],
      new Set(["body"])
    )

    expect(await within(bytes, 0, 64 * MiB, query)).toBe(13_654)
  })

  test("leave a dictionary's indices and nulls out of its values", async () => {
    // Red check: in decodedBytes, keep the bit of each null in the dictionary; this column of two
    // short values then takes 5.5 KB a row, and a page of 64 MiB 12,208 rows.
    const status = file(["status"], [[122_880, [26_732]]], {
      status: { distinct: 2, nulls: 40_960 },
    })
    const { query } = footers(status)
    const bytes = new RowBytes(
      [{ block: 0n, file: status.name, rows: 122_880, firstFileRow: 0, lastFileRow: 122_879 }],
      new Set(["status"])
    )

    expect(await within(bytes, 0, 64 * MiB, query)).toBe(MAX_PAGE_ROWS)
  })

  test("leave the headers of a dictionary's indices out of its values", async () => {
    // Red check: in decodedBytes, leave out the byte before each 256 indices. Each of these twelve
    // columns of five short values then likely takes 118 bytes a row, not 22, and a page of 64 MiB
    // a third of a row group, which DuckDB decodes whole for each page.
    const columns = Array.from({ length: 12 }, (_, index) => `status_${index}`)
    const statuses = file(
      columns,
      [[122_880, columns.map(() => 46_670)]],
      Object.fromEntries(columns.map((column) => [column, { distinct: 5, stored: 77 }]))
    )
    const { query } = footers(statuses)
    const bytes = new RowBytes(
      [{ block: 0n, file: statuses.name, rows: 122_880, firstFileRow: 0, lastFileRow: 122_879 }],
      new Set(columns)
    )

    // A page after rows were measured: the values used evenly.
    expect(await within(bytes, 0, 64 * MiB, query, 1)).toBe(MAX_PAGE_ROWS)
  })

  test("measure the rows first when a dictionary has no distinct count", async () => {
    const unknown = file(["body"], [[250, [102_438]]], { body: { distinct: null } })
    const { query } = footers(unknown)
    const bytes = new RowBytes(
      [{ block: 0n, file: unknown.name, rows: 250, firstFileRow: 0, lastFileRow: 249 }],
      new Set(["body"])
    )

    expect(await within(bytes, 0, 8 * MiB, query)).toBe(FIRST_PAGE_ROWS)
    expect(await within(bytes, 0, 8 * MiB, query, 102_400)).toBe(63)
  })

  test("never size a page below the width the read measured", async () => {
    const narrow = file(["body"], [[1_000, [1_000]]])
    const { query } = footers(narrow)
    const bytes = new RowBytes(
      [{ block: 0n, file: narrow.name, rows: 1_000, firstFileRow: 0, lastFileRow: 999 }],
      new Set(["body"])
    )

    expect(await within(bytes, 0, MiB, query)).toBe(1_000)
    expect(await within(bytes, 0, MiB, query, 10_000)).toBe(100)
  })
})
