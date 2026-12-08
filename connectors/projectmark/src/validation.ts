import type { RestQueryParams } from "@sixb/connector-rest"
import type { ProjectMarkListOptions } from "./types"

/** The most records ProjectMark returns in one page. */
export const MAX_PAGE_SIZE = 500

const RECORD_ID = /^[A-Za-z0-9_-]{1,128}$/

const ISO_8601 = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`[SixbProjectMark] ${label} must not be empty.`)

  return value
}

export function integer(value: unknown, minimum: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum)
    throw new Error(`[SixbProjectMark] ${label} must be an integer >= ${minimum}.`)

  return value
}

/**
 * The id of a record, safe to place in a URL path. ProjectMark's ids are UUIDs; checking the
 * characters keeps a caller's value, such as `..`, from addressing another route.
 */
export function recordId(value: unknown, label: string): string {
  if (typeof value !== "string" || !RECORD_ID.test(value))
    throw new Error(
      `[SixbProjectMark] Invalid ${label}: expected 1 to 128 letters, digits, "_" or "-" characters.`
    )

  return value
}

/** Professionals are the one resource with numeric ids. */
export function professionalId(value: unknown): number {
  return integer(value, 1, "professional id")
}

/** `page`, `amount`, `updatedAt` and `createdAt` as ProjectMark reads them. */
export function listQuery(options: ProjectMarkListOptions = {}): RestQueryParams {
  const { page, amount, updatedAt, createdAt } = options

  if (page !== undefined) integer(page, 1, "page")

  if (amount !== undefined && integer(amount, 1, "amount") > MAX_PAGE_SIZE)
    throw new Error(`[SixbProjectMark] amount must be at most ${MAX_PAGE_SIZE}.`)

  return {
    page,
    amount,
    updatedAt: updatedAt === undefined ? undefined : timestamp(updatedAt, "updatedAt"),
    createdAt: createdAt === undefined ? undefined : timestamp(createdAt, "createdAt"),
  }
}

function timestamp(value: unknown, label: string): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime()))
      throw new Error(`[SixbProjectMark] ${label} is an invalid Date.`)

    return value.toISOString()
  }

  if (typeof value !== "string" || !ISO_8601.test(value) || Number.isNaN(Date.parse(value)))
    throw new Error(
      `[SixbProjectMark] ${label} must be a Date or an ISO 8601 string, such as 2026-11-10T14:25:00Z.`
    )

  return value
}
