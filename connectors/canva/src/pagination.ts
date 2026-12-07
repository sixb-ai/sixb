import type { CanvaPage } from "./types"

/** Follows continuation tokens until Canva returns a page without one. */
export async function* listAll<TItem, TOptions extends { continuation?: string }>(
  list: (options: TOptions) => Promise<CanvaPage<TItem>>,
  options: TOptions
): AsyncIterable<TItem> {
  const seen = new Set<string>()
  let continuation = options.continuation

  for (;;) {
    const result = await list({ ...options, continuation })
    yield* result.items

    if (!result.continuation) return

    // A token that comes back would loop forever while claiming to list everything.
    if (seen.has(result.continuation))
      throw new Error(
        "[SixbCanva] Canva returned the same continuation token twice. The list is incomplete."
      )

    seen.add(result.continuation)
    continuation = result.continuation
  }
}
