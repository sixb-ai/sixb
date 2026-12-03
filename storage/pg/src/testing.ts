import type { SQL } from "./pg-client"

export interface PostgresStorageTestingAdapter {
  advanceConnectorConnectionTime(durationMs: number): void
  /** The storage's own pool: its sessions, as the storage opens them. */
  readonly sql: SQL
}

const adapters = new WeakMap<object, PostgresStorageTestingAdapter>()

export function registerPostgresStorageTestingAdapter(
  storage: object,
  advanceConnectorConnectionTime: (durationMs: number) => void,
  sql: SQL
): void {
  adapters.set(storage, { advanceConnectorConnectionTime, sql })
}

export function getPostgresStorageTestingAdapter(storage: object): PostgresStorageTestingAdapter {
  const adapter = adapters.get(storage)
  if (!adapter) throw new Error("[SixbPg] Storage testing adapter is unavailable.")
  return adapter
}
