import type { ProcoreSyncResult } from "../types"
import { invalidResponse, type JsonObject } from "../validation"

/** Procore takes at most 1,000 records in one sync. */
const MAX_SYNC_RECORDS = 1000

/** Checked before the request: Procore would refuse the whole batch. */
export function syncBatch<T>(updates: T[]): T[] {
  if (!Array.isArray(updates) || updates.length === 0 || updates.length > MAX_SYNC_RECORDS)
    throw new Error(
      `[SixbProcore] A sync takes 1 to ${MAX_SYNC_RECORDS} records. Split larger batches.`
    )

  return updates
}

/** A sync action answers HTTP 200 with `entities` and `errors`, however many records failed. */
export function syncResult<TEntity, TInput>(
  body: JsonObject,
  operation: string
): ProcoreSyncResult<TEntity, TInput> {
  const entities = body.entities ?? []
  const errors = body.errors ?? []

  if (!Array.isArray(entities) || !Array.isArray(errors))
    throw invalidResponse(operation, "expected entities and errors to be arrays")

  return { entities, errors }
}
