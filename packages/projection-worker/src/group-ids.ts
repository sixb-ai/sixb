import { groupRef, type Schema } from "@sixb/core"
import type { ProjectedValueCoercionResult } from "./projection-value-coercion"

/**
 * The group references a `groupRef.fromId` column holds: one from a string column, a list from a
 * json one, whose shape row validation does not prove.
 *
 * Ids the project does not define are kept as they are. They match no one, `sixb check` counts
 * them, and they work as soon as a group has that id, without the projection running again.
 *
 * Blank ids name no group, and neither do the nulls an aggregation leaves in a list.
 */
export function projectGroupIds(schema: Schema, value: unknown): ProjectedValueCoercionResult {
  if (schema === "groupRef") {
    if (typeof value !== "string") return { ok: false, errorMessage: "must hold a group id" }
    return { ok: true, value: value.trim() ? groupRef(value) : undefined }
  }

  if (!Array.isArray(value)) {
    return { ok: false, errorMessage: "must hold an array of group ids" }
  }

  const ids = new Set<string>()
  for (const id of value) {
    if (id === null) continue
    if (typeof id !== "string") {
      return { ok: false, errorMessage: "must hold an array of group ids, each a string" }
    }
    if (id.trim()) ids.add(id)
  }

  return { ok: true, value: [...ids].map((id) => groupRef(id)) }
}
