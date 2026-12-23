import type { PgNotifications } from "./notifications"
import type { SQL } from "./pg-client"

/** What a storage lets the broker made on it use, so that a process opens no others for it. */
export interface PgSharedConnections {
  readonly sql: SQL
  readonly notifications: PgNotifications
}

/** Kept here, not on the storage: they are no part of what a project sees of it. */
const shared = new WeakMap<object, PgSharedConnections>()

export function shareConnections(storage: object, connections: PgSharedConnections): void {
  shared.set(storage, connections)
}

export function sharedConnectionsOf(storage: object): PgSharedConnections {
  const connections = shared.get(storage)
  if (!connections) {
    throw new Error("[SixbPg] PostgresBroker takes the project's PostgresStorage.")
  }
  return connections
}
