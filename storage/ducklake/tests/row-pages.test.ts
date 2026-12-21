import { describe, expect, test } from "bun:test"
import {
  BLOCK_ROW_IDS,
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

  test("take fewer rows the wider they are, and the less memory pages have", () => {
    // Red check: return MAX_PAGE_ROWS from pageRows; a page of 1 MiB rows then holds 120 GiB.
    const rowsOf = (characters: number, bytes = 128 * MiB) => {
      const width = new RowWidth()
      for (let row = 0; row < 1_000; row++) width.measure({ text: "x".repeat(characters) })
      return width.pageRows(bytes)
    }

    expect(rowsOf(10)).toBe(122_880)
    expect(rowsOf(10, 16 * MiB)).toBe(122_880)
    expect(rowsOf(10_000)).toBeGreaterThan(13_000)
    expect(rowsOf(10_000)).toBeLessThan(13_500)
    expect(rowsOf(1024 * 1024)).toBe(127)
    expect(rowsOf(1024 * 1024, 32 * MiB)).toBe(31)
    expect(rowsOf(2 * MiB, MiB)).toBe(1)
  })

  test("count a row's width in UTF-8 bytes", () => {
    // Red check: count JSON.stringify(row).length, which counts each of these characters once and
    // gives the second read pages three times too large.
    const rowsOf = (character: string) => {
      const width = new RowWidth()
      for (let row = 0; row < 64; row++) width.measure({ text: character.repeat(MiB) })
      return width.pageRows(128 * MiB)
    }

    expect(rowsOf("x")).toBe(127)
    expect(rowsOf("日")).toBe(42)
  })

  test("measure every row of the first page", () => {
    // Red check: measure one row in 256 from the first; the wide rows after the first are then
    // never seen, and the next page holds 122,880 of them.
    const width = new RowWidth()
    width.measure({ text: "" })
    for (let row = 1; row < 64; row++) width.measure({ text: "x".repeat(1024 * 1024) })

    expect(width.pageRows(128 * MiB)).toBeLessThan(140)
  })
})
