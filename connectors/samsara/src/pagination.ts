import type { SamsaraPage } from "./types"

/**
 * Walks a list page by page, sending each page's `endCursor` as the next `after`, until a page
 * says `hasNextPage: false`.
 */
export async function* walkPages<TRecord>(
  read: (after: string | undefined) => Promise<SamsaraPage<TRecord>>,
  after?: string
): AsyncIterable<TRecord> {
  const seen = new Set<string>()

  for (let cursor = after; ; ) {
    const page = await read(cursor)

    yield* page.data

    const { endCursor, hasNextPage } = page.pagination

    if (!hasNextPage) return

    if (!endCursor || seen.has(endCursor))
      throw new Error(
        `[SixbSamsara] Pagination did not advance: a page with more to come returned ${endCursor ? "a cursor it had already returned" : "no cursor"}.`
      )

    seen.add(endCursor)
    cursor = endCursor
  }
}
