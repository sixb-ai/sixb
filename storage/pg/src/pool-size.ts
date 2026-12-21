import {
  type ConnectionBudget,
  connectionsFor,
  STORAGE_CONNECTIONS_OUTSIDE_POOL,
} from "@sixb/core/internal/machine"

/**
 * The pool's size: `max`, else what the process's connection budget leaves the pool. A `max` that
 * does not fit a budget `SIXB_DB_CONNECTIONS` states is refused, rather than exceeded.
 */
export function resolvePoolSize(max: number | undefined, budget: ConnectionBudget): number {
  if (max === undefined) {
    return budget.pool
  }

  if (!Number.isSafeInteger(max) || max < 1) {
    throw new Error("[SixbPg] PostgresStorage max must be a positive integer.")
  }

  if (budget.stated && max > budget.pool) {
    const lake = budget.connections - STORAGE_CONNECTIONS_OUTSIDE_POOL - budget.pool
    throw new Error(
      `[SixbPg] PostgresStorage({ max: ${max} }) does not fit ${budget.source}. Of those ` +
        `${budget.connections} connections, 1 listens for queued work, 1 renews leases and ` +
        `${lake} are the lake's, for ${budget.lakeOperations} operation(s) on a PostgreSQL ` +
        `catalog: the pool gets ${budget.pool}. Raise SIXB_DB_CONNECTIONS to ` +
        `${connectionsFor({ pool: max })}, or leave max out.`
    )
  }

  return max
}
