import { describe, expect, test } from "bun:test"
import { BLOCK_ROW_IDS, RowPages, RowWidth } from "../src/internal/row-pages"

/** Full blocks, but for those given another count. */
const blocks = (...counts: readonly (readonly [index: number, rows: number])[]) =>
  counts.map(([index, rows]) => ({ index: BigInt(index), rows }))

const all = { offset: 0, limit: undefined }

describe("row pages", () => {
  test("gather blocks up to the size asked, over the gaps deleted rows leave", () => {
    const pages = new RowPages(blocks([0, 2_048], [1, 100], [50, 1_900], [9_000_000_000, 100]), all)

    expect(pages.next(4_096)).toEqual({ from: 0n, to: 51n * 2_048n, skip: 0 })
    expect(pages.next(4_096)).toEqual({
      from: 9_000_000_000n * 2_048n,
      to: 9_000_000_001n * 2_048n,
      skip: 0,
    })
    expect(pages.next(4_096)).toBeNull()
  })

  test("hold a block at least, however small the size asked", () => {
    const pages = new RowPages(blocks([0, 2_048], [1, 2_048]), all)

    expect(pages.next(1)).toEqual({ from: 0n, to: 2_048n, skip: 0 })
    expect(pages.next(1)).toEqual({ from: 2_048n, to: 4_096n, skip: 0 })
    expect(pages.next(1)).toBeNull()
  })

  test("start at the block an offset falls in, and end at the one a limit falls in", () => {
    const pages = new RowPages(blocks([0, 1_000], [1, 1_000], [2, 1_000], [3, 1_000]), {
      offset: 1_250,
      limit: 1_500,
    })

    expect(pages.next(1_000)).toEqual({ from: 2_048n, to: 4_096n, skip: 250 })
    expect(pages.next(5_000)).toEqual({ from: 4_096n, to: 6_144n, skip: 0, take: 750 })
    expect(pages.next(5_000)).toBeNull()
  })

  test("are none past the last row, or for a limit of 0", () => {
    const rows = blocks([0, 1_000], [1, 1_000])

    expect(new RowPages([], all).next(5_000)).toBeNull()
    expect(new RowPages(rows, { offset: 2_000, limit: undefined }).next(5_000)).toBeNull()
    expect(new RowPages(rows, { offset: 0, limit: 0 }).next(5_000)).toBeNull()
    expect(new RowPages(rows, { offset: 1_000, limit: 1_000 }).next(5_000)).toEqual({
      from: BigInt(BLOCK_ROW_IDS),
      to: BigInt(2 * BLOCK_ROW_IDS),
      skip: 0,
    })
  })

  test("take fewer rows the wider they are", () => {
    // Red check: return MAX_PAGE_ROWS from pageRows; a page of 1 MiB rows then holds 120 GiB.
    const rowsOf = (characters: number) => {
      const width = new RowWidth()
      for (let row = 0; row < 1_000; row++) width.measure({ text: "x".repeat(characters) })
      return width.pageRows()
    }

    expect(rowsOf(10)).toBe(122_880)
    expect(rowsOf(10_000)).toBeGreaterThan(13_000)
    expect(rowsOf(10_000)).toBeLessThan(13_500)
    expect(rowsOf(1024 * 1024)).toBe(127)
  })
})
