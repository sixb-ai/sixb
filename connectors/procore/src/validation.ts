export type JsonObject = Record<string, unknown>

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`[SixbProcore] ${label} must not be empty.`)

  return value
}

export function integer(value: number, minimum: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < minimum)
    throw new Error(`[SixbProcore] ${label} must be an integer >= ${minimum}.`)

  return value
}

/**
 * Procore ids are positive integers, past 32 bits in newer regions. Checking one keeps a caller's
 * value from reshaping the URL path.
 */
export function id(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new Error(`[SixbProcore] Invalid ${label}: expected a positive integer.`)

  return value
}

/** A path segment Procore names by a string, such as a filter or a batch id. */
export function segment(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[\w.-]{1,200}$/.test(value))
    throw new Error(
      `[SixbProcore] Invalid ${label}: expected letters, digits, "_", "." or "-" characters.`
    )

  return value
}

export function invalidResponse(operation: string, reason: string): Error {
  return new Error(`[SixbProcore] Invalid Procore response to ${operation}: ${reason}.`)
}
