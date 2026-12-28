import type { ProcorePage, ProcorePageOptions } from "./types"

/**
 * The page the `Link` header names `rel="next"`. Procore leaves it out on the last page, so a list
 * ends where it does.
 */
export function nextPage(link: string | null): number | undefined {
  // Matched link by link rather than split on commas, which a URL may hold, as in `sort=a,b`.
  for (const [, url, rel] of link?.matchAll(/<([^>]*)>\s*;\s*rel="?([^";,]+)"?/g) ?? []) {
    if (rel?.toLowerCase() !== "next" || url === undefined) continue

    const page = Number(URL.parse(url, "https://api.procore.com")?.searchParams.get("page"))
    if (Number.isSafeInteger(page) && page > 0) return page

    // Ending here would claim to have listed everything.
    throw new Error("[SixbProcore] Procore's next page link names no page. The list is incomplete.")
  }

  return undefined
}

/** Reads page after page, from `options.page` or the first, until Procore names no next one. */
export async function* listAll<TItem, TOptions extends ProcorePageOptions>(
  list: (options: TOptions) => Promise<ProcorePage<TItem>>,
  options: TOptions
): AsyncIterable<TItem> {
  let page = options.page ?? 1

  for (;;) {
    const result = await list({ ...options, page })
    yield* result.items

    // A next page that does not move forward would loop forever while claiming to list everything.
    if (result.nextPage === undefined) return
    if (result.nextPage <= page)
      throw new Error(
        `[SixbProcore] Procore named page ${result.nextPage} after page ${page}. The list is incomplete.`
      )

    page = result.nextPage
  }
}
