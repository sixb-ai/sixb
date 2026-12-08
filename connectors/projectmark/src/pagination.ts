/**
 * Walks a list page by page. ProjectMark numbers its pages and says nothing of how many there are,
 * so the walk ends on the first page that is not full.
 */
export async function* walkPages<TRecord extends { id: string | number }>(
  read: (page: number) => Promise<TRecord[]>,
  amount: number,
  startPage = 1
): AsyncIterable<TRecord> {
  let previousFirstId: string | number | undefined

  for (let page = startPage; ; page++) {
    const records = await read(page)
    const firstId = records[0]?.id

    if (firstId !== undefined && firstId === previousFirstId)
      throw new Error(
        `[SixbProjectMark] Pagination did not advance: page ${page} starts with the same record as page ${page - 1}.`
      )

    yield* records

    // A short page is the last one. A longer one means the route ignored `amount` and sent the
    // whole list at once, so there is nothing left to ask for either.
    if (records.length !== amount) return

    previousFirstId = firstId
  }
}
