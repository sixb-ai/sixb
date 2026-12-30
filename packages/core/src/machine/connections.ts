/**
 * The roles `sixb serve` starts a process in, the one list of them (`ProductionRole` in `sixb`).
 * It sets `SIXB_ROLE` before it loads the project, so the providers the project constructs size
 * themselves for it.
 */
export type ProcessRole = "web" | "orchestrator" | "agents" | "worker"

/**
 * The connections a process may open to its storage's database, and how they divide between its
 * providers. The storage takes one to listen for queued work, one to renew leases, and its pool;
 * the lake takes two per operation on a PostgreSQL catalog. Each provider stays within its part,
 * so the process stays within the whole, whatever it does.
 */
export interface ConnectionBudget {
  /** Every connection. */
  readonly connections: number
  /** Whether `SIXB_DB_CONNECTIONS` set it: a provider option that does not fit it is refused. */
  readonly stated: boolean
  /** Where `connections` comes from, as messages name it. */
  readonly source: string
  /** The storage pool's part. */
  readonly pool: number
  /** Lake operations at once on a PostgreSQL catalog. */
  readonly lakeOperations: number
}

/** The storage's connections outside its pool: one listens for queued work, one renews leases. */
export const STORAGE_CONNECTIONS_OUTSIDE_POOL = 2

/** What a lake operation holds on a PostgreSQL catalog: its transaction, and a read beside it. */
export const CATALOG_CONNECTIONS_PER_LAKE_OPERATION = 2

/** Past a few, more lake operations at once stop paying: they share DuckDB's threads. */
const MAX_LAKE_OPERATIONS = 4

/**
 * The fewest connections that divide: a pool of 2, a transaction and a query beside it, the 2
 * outside the pool, and 2 for one lake operation.
 */
const MIN_CONNECTIONS = 6

/**
 * A role's connections, unless `SIXB_DB_CONNECTIONS` says otherwise. The web server gets a pool of 4,
 * for a few edits and searches at once beside the reads that must stay fast. The worker gets a pool
 * of 6, which runs a few projections and workflows at once beside 2 lake operations. Agents get the
 * fewest that divide: a turn mostly waits on its model, and what it writes itself is short work,
 * which its tools' searches and edits leave a connection to. A deployed project runs one of each: 32
 * connections together, and 46 while a deploy starts the next web server and agents beside the ones
 * that drain, which a managed PostgreSQL of 2 GB (47 connections) holds.
 */
const ROLE_CONNECTIONS: Readonly<Record<ProcessRole, number>> = {
  web: 8,
  orchestrator: 6,
  agents: 6,
  worker: 12,
}

/**
 * A process no role names: `sixb dev`, which runs every role in one, a script, a test. A pool of
 * 10 and 4 lake operations.
 */
const DEFAULT_CONNECTIONS = 20

/**
 * A process on a branch, whatever its role: each of a deployed preview's, or `sixb dev --branch` on a
 * developer's computer. Both reach production's database, where the branch's copy is a schema, so
 * each counts beside production's own processes. The project's own storage and lake only
 * open the copy there: they connect to nothing.
 *
 * `SIXB_DB_CONNECTIONS` does not move it: a branch runs with production's values, and that one is
 * sized for production's processes. A copy's login opens few connections, whoever runs on it.
 */
const BRANCH_CONNECTIONS = 6

/** What `pg_stat_activity` shows a role's connections as. */
const APPLICATION_NAMES: Readonly<Record<ProcessRole, string>> = {
  web: "sixb web",
  orchestrator: "sixb orchestrator",
  agents: "sixb agents",
  worker: "sixb worker",
}

type Env = Readonly<Record<string, string | undefined>>

/**
 * This process's connection budget: a branch's, else `SIXB_DB_CONNECTIONS`, else its role's, else
 * the default. Providers read it as they are constructed, so a budget that cannot divide stops the
 * process as it starts.
 */
export function readConnectionBudget(env: Env = process.env): ConnectionBudget {
  // Not stated: a project's own max still wins on a branch, as it does in production.
  // `SIXB_BRANCH` is the variable branch mode reads (`branch-mode/mode.ts`).
  if (env.SIXB_BRANCH) {
    return {
      ...splitConnections(BRANCH_CONNECTIONS),
      stated: false,
      source: "a branch's default",
    }
  }

  const stated = statedConnections(env)
  if (stated !== undefined) {
    return {
      ...splitConnections(stated),
      stated: true,
      source: `SIXB_DB_CONNECTIONS=${stated}`,
    }
  }

  const role = readProcessRole(env)
  if (role === undefined) {
    return {
      ...splitConnections(DEFAULT_CONNECTIONS),
      stated: false,
      source: "the default",
    }
  }

  return {
    ...splitConnections(ROLE_CONNECTIONS[role]),
    stated: false,
    source: `the ${role} role's default`,
  }
}

/**
 * The name this process's connections carry, `sixb worker`, or `sixb` outside a role. Undefined
 * when `PGAPPNAME` names them: PostgreSQL's clients read it themselves.
 */
export function readApplicationName(env: Env = process.env): string | undefined {
  if (env.PGAPPNAME) return undefined

  const role = readProcessRole(env)
  return role === undefined ? "sixb" : APPLICATION_NAMES[role]
}

/**
 * How `connections` divide. The lake gets one operation for every four connections past the two
 * outside the pool, from one to four, and the pool the rest: the lake's catalog never holds more
 * than the pool.
 */
export function splitConnections(
  connections: number
): Pick<ConnectionBudget, "connections" | "pool" | "lakeOperations"> {
  const shared = connections - STORAGE_CONNECTIONS_OUTSIDE_POOL
  const byConnections = Math.floor(shared / (2 * CATALOG_CONNECTIONS_PER_LAKE_OPERATION))
  const lakeOperations = Math.max(1, Math.min(MAX_LAKE_OPERATIONS, byConnections))

  return {
    connections,
    pool: shared - lakeOperations * CATALOG_CONNECTIONS_PER_LAKE_OPERATION,
    lakeOperations,
  }
}

/**
 * The fewest connections that give the pool `pool` connections and the lake `lakeOperations`
 * operations. Undefined when no budget gives the lake that many.
 */
export function connectionsFor(needs: {
  readonly pool?: number
  readonly lakeOperations?: number
}): number | undefined {
  const { pool = 0, lakeOperations = 1 } = needs
  if (lakeOperations > MAX_LAKE_OPERATIONS) return undefined

  for (let connections = MIN_CONNECTIONS; ; connections++) {
    const split = splitConnections(connections)
    if (split.pool >= pool && split.lakeOperations >= lakeOperations) return connections
  }
}

function statedConnections(env: Env): number | undefined {
  const stated = env.SIXB_DB_CONNECTIONS?.trim()
  if (!stated) return undefined

  const connections = Number(stated)
  if (!Number.isSafeInteger(connections) || connections < 1) {
    throw new Error(`[Sixb] SIXB_DB_CONNECTIONS must be a positive integer, got '${stated}'.`)
  }
  if (connections < MIN_CONNECTIONS) {
    throw new Error(
      `[Sixb] SIXB_DB_CONNECTIONS=${connections} is too few: a process needs at least ` +
        `${MIN_CONNECTIONS}, a pool of 2, 1 connection to listen for queued work, 1 to renew ` +
        "leases and 2 for a lake operation."
    )
  }

  return connections
}

function readProcessRole(env: Env): ProcessRole | undefined {
  const role = env.SIXB_ROLE?.trim()
  if (!role) return undefined
  if (isProcessRole(role)) return role

  const roles = Object.keys(ROLE_CONNECTIONS).join(", ")
  throw new Error(
    `[Sixb] SIXB_ROLE is '${role}', which is no role of \`sixb serve\` (${roles}). Unset it: ` +
      "`sixb serve` sets it for the process it starts."
  )
}

function isProcessRole(role: string): role is ProcessRole {
  return Object.hasOwn(ROLE_CONNECTIONS, role)
}
