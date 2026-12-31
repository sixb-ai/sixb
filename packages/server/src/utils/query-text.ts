/**
 * A route's `transform`, for query parameters that hold what someone typed: it gives each one back
 * as it was sent.
 *
 * Elysia's query parser reads a value before the route's schema does: it makes a list of `a, b`
 * and an object of `{"a":1}`, which a schema for text then refuses.
 */
export function queryText(...names: readonly string[]) {
  return ({ query, request }: { query: Record<string, unknown>; readonly request: Request }) => {
    const sent = new URL(request.url).searchParams

    for (const name of names) {
      const text = sent.get(name)
      if (text !== null) query[name] = text
    }
  }
}
