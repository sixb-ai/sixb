import { z } from "zod"

/**
 * A query parameter that names several things: `?columns=id,title`.
 *
 * Elysia's query parser splits any comma-separated value into an array before validation, and
 * pushes a repeated key's value into the existing array as-is. `?columns=id`, `?columns=id,title`,
 * `?columns=id&columns=title` and `?columns=x&columns=id,title` therefore arrive as a string, a
 * flat array, a flat array, and a nested array. All of them name the same thing: a list.
 */
export function queryList<TItem extends z.ZodTypeAny>(item: TItem) {
  return z.preprocess(flattenQueryList, z.array(item))
}

function flattenQueryList(value: unknown): unknown {
  if (typeof value !== "string" && !Array.isArray(value)) return value
  const items = [value].flat(Number.POSITIVE_INFINITY)
  if (!items.every((item) => typeof item === "string")) return value
  return items
    .flatMap((item) => item.split(","))
    .map((item) => item.trim())
    .filter(Boolean)
}
