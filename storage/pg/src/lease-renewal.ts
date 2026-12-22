import type { SQLClient } from "./pg-client"
import { type PgStoreClient, runPgTransaction } from "./transactions"

/**
 * How long a renewal waits for its row's lock. Renewals run one after the other on a connection of
 * their own, outside the pool, so one that waits never holds up the others for longer.
 *
 * A renewal that gave up is tried again at the next one. A run's lease lasts 60 s and is renewed
 * every 20 s, and its worker lets it go 10 s before it ends (`RUN_LEASE_MS`, `keepLease`): the try
 * after a renewal that gave up still lands with those 10 s to spare, less the seconds both waited.
 */
const LOCK_TIMEOUT = "1s"

/**
 * Runs a lease renewal, the only way any of them reaches `leases`. The limit is the transaction's:
 * a pooler refuses a startup parameter it was not told to ignore, and hands a session's settings to
 * whoever uses its connection next.
 */
export function renewPgLease<T>(
  leases: PgStoreClient,
  renew: (sql: SQLClient) => Promise<T>
): Promise<T> {
  return runPgTransaction(leases, renew, { lockTimeout: LOCK_TIMEOUT })
}
