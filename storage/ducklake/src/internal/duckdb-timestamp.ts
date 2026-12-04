import { LakeStorageError } from "@sixb/core/lake-storage"
import { TIMESTAMP_FORMAT, timestampRefusal } from "./value-limits"

/**
 * The string to append for a `timestamp` value.
 *
 * DuckDB's appender reads the date and time of a varchar and drops what follows, an offset or a
 * zone name: `2017-01-02T09:51:02-08:00` would be stored eight hours early, and so would
 * `2017-01-02 09:51:02 PST`. An offset is rewritten in UTC (`...Z`), at millisecond precision, and
 * any other zone than UTC is refused.
 */
export function normalizeDuckDbTimestampValue(value: unknown): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value !== "string") return String(value)

  const refusal = timestampRefusal(value)
  if (refusal !== null) throw new LakeStorageError(`[SixbDuckLake] ${refusal}`)

  // The dataset's validation refused what `Date` cannot parse.
  const offset = TIMESTAMP_FORMAT.exec(value)?.groups?.offset
  return offset === undefined ? value : new Date(value).toISOString()
}
