import type { CanvaPage } from "./types"

export type JsonObject = Record<string, unknown>

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function nonEmpty(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`[SixbCanva] ${label} must not be empty.`)

  return value
}

export function integer(value: number, minimum: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < minimum)
    throw new Error(`[SixbCanva] ${label} must be an integer >= ${minimum}.`)

  return value
}

/** Canva ids share one format. Checking it keeps a caller's value from reshaping the URL path. */
export function pathId(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,50}$/.test(value))
    throw new Error(
      `[SixbCanva] Invalid ${label}: expected 1 to 50 letters, digits, "_" or "-" characters.`
    )

  return value
}

/** The object Canva wraps a result in, such as `design` in `{ "design": { … } }`. */
export function envelope<T>(body: JsonObject, key: string): T {
  const value = body[key]
  if (!isRecord(value)) throw invalidResponse(`"${key}" is missing`)

  return value as T
}

export function page<TItem>(body: JsonObject): CanvaPage<TItem> {
  const { items, continuation } = body
  if (!Array.isArray(items)) throw invalidResponse(`"items" is missing`)
  if (continuation != null && typeof continuation !== "string")
    throw invalidResponse(`"continuation" is not a string`)

  return { items: items as TItem[], ...(continuation ? { continuation } : {}) }
}

export function invalidResponse(reason: string): Error {
  return new Error(`[SixbCanva] Invalid Canva API response: ${reason}.`)
}

/** A stream or a string would be sent with an unknown length, or as text. */
export function fileBody<T>(value: T, label: string): T {
  if (!(value instanceof Blob || value instanceof ArrayBuffer || value instanceof Uint8Array))
    throw new Error(`[SixbCanva] ${label} must be a Blob, an ArrayBuffer or a Uint8Array.`)

  return value
}

/** Canva reads names from a header, Base64-encoded so that any character survives the trip. */
export function base64(value: string, label: string): string {
  return Buffer.from(nonEmpty(value, label), "utf8").toString("base64")
}
