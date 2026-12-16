import type { SamsaraTimeInput } from "./types"

/** The most records Samsara returns in one page of the lists that take a `limit`. */
export const MAX_PAGE_SIZE = 512

const RFC_3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`[SixbSamsara] ${label} must not be empty.`)

  return value
}

export function integer(value: unknown, minimum: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum)
    throw new Error(`[SixbSamsara] ${label} must be an integer >= ${minimum}.`)

  return value
}

export function pageSize(value: number | undefined): number | undefined {
  if (value !== undefined && integer(value, 1, "limit") > MAX_PAGE_SIZE)
    throw new Error(`[SixbSamsara] limit must be at most ${MAX_PAGE_SIZE}.`)

  return value
}

/**
 * The id of a record, safe to place in a URL path. Vehicles and drivers also take an external id,
 * such as `samsara.vin:1FVACWFE0RHUT5380`; its colon stays as it is, the way Samsara documents it.
 */
export function pathId(value: unknown, label: string): string {
  const id = nonEmpty(value, label)

  if (id === "." || id === "..") throw new Error(`[SixbSamsara] Invalid ${label}: ${id}`)

  return encodeURIComponent(id).replaceAll("%3A", ":")
}

/** A list of ids or values, sent comma separated. Empty means no filter. */
export function list(
  values: readonly string[] | undefined,
  label: string,
  max = Number.POSITIVE_INFINITY
): string[] | undefined {
  if (values === undefined || values.length === 0) return undefined

  if (values.length > max) throw new Error(`[SixbSamsara] ${label} takes at most ${max} values.`)

  return values.map((value) => {
    const entry = nonEmpty(value, `each of ${label}`)

    if (entry.includes(",")) throw new Error(`[SixbSamsara] ${label} values must not contain ",".`)

    return entry
  })
}

/** A list Samsara requires: at least one value. */
export function requiredList(
  values: readonly string[] | undefined,
  label: string,
  max?: number
): string[] {
  const entries = list(values, label, max)

  if (!entries) throw new Error(`[SixbSamsara] ${label} must name at least one value.`)

  return entries
}

/** An instant as Samsara reads it: RFC 3339. A Date is sent in UTC. */
export function time(value: SamsaraTimeInput | undefined, label: string): string | undefined {
  if (value === undefined) return undefined

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error(`[SixbSamsara] ${label} is an invalid Date.`)

    return value.toISOString()
  }

  if (typeof value !== "string" || !RFC_3339.test(value) || Number.isNaN(Date.parse(value)))
    throw new Error(
      `[SixbSamsara] ${label} must be a Date or an RFC 3339 string, such as 2026-12-15T02:07:21Z.`
    )

  return value
}

export function requiredTime(value: SamsaraTimeInput | undefined, label: string): string {
  const instant = time(value, label)

  if (instant === undefined) throw new Error(`[SixbSamsara] ${label} is required.`)

  return instant
}
