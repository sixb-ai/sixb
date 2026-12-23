/// <reference path="./sql.d.ts" />
// Keep SQL module declarations visible to downstream workspaces that typecheck this package from
// source.

import { AsyncLocalStorage } from "node:async_hooks"
import type {
  MigrationCapableStorage,
  Storage,
  StorageMigrator,
  StorageTransaction,
  StorageTransactionOptions,
} from "@sixb/core"
import { readApplicationName, readConnectionBudget } from "@sixb/core/internal/machine"
import { ProviderMaterializationTransactionLifecycle } from "@sixb/core/internal/ontology-storage-provider"
import {
  createTransactionStorageProxy,
  throwNestedStorageTransaction,
} from "@sixb/core/internal/storage"
import {
  createAgentOperationScope,
  createAuthOperationScope,
  createEventLogOperationScope,
  createJoinableRunOperationScope,
  createObjectOperationScope,
  createOntologyOperationScope,
  createOperationScopedFacade,
  createStorageOperationScope,
  createWorkflowRunOperationScope,
} from "@sixb/core/internal/storage-operation-scope"
import {
  type AiCostStorage,
  type AiLimitStorage,
  type AiUsageStorage,
  type Branches,
  type ObjectQueryPreparationPlan,
  type ObjectQueryPreparationResult,
  type ObjectStorage,
  type QueryPreparationCapableStorage,
  StorageTransactionError,
} from "@sixb/core/storage"
import { limitLastingWork } from "./admission"
import { PgAgentStorage } from "./agents"
import { PgAuthStorage } from "./auth-storage"
import { PG_BRANCH_TIMEOUTS, type PgBranchSession, PgStorageBranches } from "./branches"
import { PgConnectorConnectionStorage } from "./connector-connection-storage"
import { createPostgresStorageMigrators, dropSchema } from "./migrations"
import { PgObjectStorage, PgSortIndexCatalog } from "./objects"
import { preparePgObjectQueries } from "./objects/prepare-queries"
import { ensurePgObjectQueryIndexes, type PgObjectQueryIndex } from "./objects/query-indexes"
import { PgHostedBranchStorage } from "./pg-branch-storage"
import { resolvePoolSize } from "./pool-size"

export type { PgObjectQueryIndex, PgObjectQueryIndexScope } from "./objects/query-indexes"

import { type PgObjectTextCountIndex, preparePgObjectTextCounts } from "./objects/text-count-index"

export { PostgresBroker } from "./broker"
export type { PgObjectTextCountIndex } from "./objects/text-count-index"

import { PgNotifications } from "./notifications"
import { PgOntologyStorage, type PgOntologyTransactionContext } from "./ontology-storage"
import type { PgRootOperation } from "./ontology-storage/shared"
import { PgStatisticsRefresh, PgTableChanges } from "./ontology-storage/statistics"
import { PgActionRunStorage } from "./pg-action-run-storage"
import { PgActivityStorage } from "./pg-activity-storage"
import { PgAiCostStorage } from "./pg-ai-cost-storage"
import { PgAiLimitStorage } from "./pg-ai-limit-storage"
import { PgAiUsageStorage } from "./pg-ai-usage-storage"
import { PgArtifactStorage } from "./pg-artifact-storage"
import { createPgClient, type SQL } from "./pg-client"
import { PgDatasetIngestStorage } from "./pg-dataset-ingest-storage"
import { PgEventLogStorage, PgEventLogTransaction } from "./pg-event-log-storage"
import { PgExecutionStorage } from "./pg-execution-storage"
import { PgFileDownloadGrantStorage } from "./pg-file-download-grant-storage"
import { PgFileUploadSessionStorage } from "./pg-file-upload-session-storage"
import { PgJobStorage } from "./pg-job-storage"
import { PgLakeRetentionRunStorage } from "./pg-lake-retention-run-storage"
import { PgLogStorage } from "./pg-log-storage"
import { PgMaintenanceHeartbeatStorage } from "./pg-maintenance-heartbeat-storage"
import { PgPipelineRunStorage } from "./pg-pipeline-run-storage"
import { PgProjectionRunStorage } from "./pg-projection-run-storage"
import { PgSyncRunStorage } from "./pg-sync-run-storage"
import { PgTimeseriesStorage } from "./pg-timeseries-storage"
import { PgWebhookRunStorage } from "./pg-webhook-run-storage"
import { PgWorkflowRunStorage } from "./pg-workflow-run-storage"
import { PgShareGrantStorage } from "./share-grant-storage"
import { PgShareSessionStorage } from "./share-session-storage"
import { shareConnections } from "./shared-connections"
import { asStorageTransactionConflict } from "./storage-errors"
import { registerPostgresStorageTestingAdapter } from "./testing"
import { type PgStoreClient, runPgTransaction } from "./transactions"
import { PgWorkWakeups } from "./work-wakeups"

/** How long production's storage keeps its connection, in a process it only opens a branch for. */
const OPENS_THE_BRANCH_IDLE_MS = 1_000

export interface PostgresStorageOptions {
  /**
   * Full connection string (e.g. DATABASE_URL). Takes precedence over individual fields.
   *
   * Add `sslnegotiation=direct` (with `sslmode=require`, `verify-ca` or `verify-full`) to open TLS
   * directly, as libpq does against PostgreSQL 17 or later. It saves a round trip per connection.
   * On Bun 1.4.0–1.4.2 it also avoids a bug that keeps in memory every byte read over a TLS
   * connection negotiated the classic way.
   */
  connectionString?: string

  /** PostgreSQL host. Defaults to 'localhost'. */
  host?: string
  /** PostgreSQL port. Defaults to 5432. */
  port?: number
  /** Database name. */
  database?: string
  /** Database user. */
  user?: string
  /** Database password. */
  password?: string

  /**
   * Maximum number of connections in the pool. Defaults to what the process's connection budget
   * leaves it (README, "Connection budget"): 10 outside `sixb serve`, 2 on a branch. Lease renewals
   * connect outside it, on one more, and workers listen for queued work on another.
   */
  max?: number
  /**
   * Counts, facets and summaries at once, out of the work that may last; defaults to 1. Whatever it
   * is, one connection of the pool is left to reads by id and other short work.
   */
  maxConcurrentAggregates?: number
  /** Idle connection timeout in milliseconds. Defaults to 60000. */
  idleTimeoutMillis?: number

  /**
   * Server-side `statement_timeout` (ms) applied to every connection in the pool. A query
   * exceeding it is cancelled by PostgreSQL, which frees its pooled connection instead of
   * pinning it indefinitely. Without this, a single stalled query can starve a small pool
   * until the process is restarted. Unset by default (no timeout). Set per role — keep it
   * generous or unset for workers that run long migrations/bulk writes.
   */
  statementTimeoutMillis?: number
  /**
   * Server-side `idle_in_transaction_session_timeout` (ms) applied to every connection. A
   * transaction left open and idle beyond it is aborted by PostgreSQL, releasing the
   * connection. Unset by default (no timeout).
   */
  idleInTransactionSessionTimeoutMillis?: number

  /**
   * Grace period (ms) for {@link PostgresStorage.close}. On shutdown the pool stops
   * accepting new queries and waits up to this long for in-flight queries to finish before
   * destroying the connections, so a restart drains cleanly instead of severing live work.
   * Defaults to 5000.
   */
  shutdownTimeoutMillis?: number

  /** Seconds to wait when establishing a connection. Defaults to 10000. */
  connectTimeoutMillis?: number
  /**
   * Whether to use server-side prepared statements (porsager's default, faster against a
   * direct Postgres connection). Behind PgBouncer transaction mode they require PgBouncer
   * >= 1.21 with `max_prepared_statements > 0`; set `false` for an older PgBouncer or when
   * that setting is 0. Defaults to `true`.
   */
  prepare?: boolean

  /** PostgreSQL schema name for all Sixb tables. Defaults to 'sixb'. */
  schemaName?: string

  /** SSL configuration. */
  ssl?: boolean | "require" | "prefer"
}

/**
 * PostgreSQL storage provider for Sixb.
 *
 * Bundles Sixb storage adapters, including the AI accounting ledger, behind a shared PostgreSQL
 * connection pool (porsager `postgres`), which reliably reclaims connections under load.
 *
 * The storage exposes a core `StorageMigrator`. Sixb CLI startup and
 * `sixb db migrate` run it automatically through `migrateStorage(storage)`.
 *
 * Usage:
 * ```ts
 * const pg = new PostgresStorage({
 *   connectionString: process.env.DATABASE_URL!,
 * })
 *
 * export const sixb = createSixb({
 *   storage: pg,
 *   broker: new PostgresBroker(pg),
 * })
 * ```
 */
export class PostgresStorage implements MigrationCapableStorage, QueryPreparationCapableStorage {
  readonly objects: ObjectStorage
  readonly ontology: PgOntologyStorage
  readonly auth: PgAuthStorage
  readonly executions: PgExecutionStorage
  readonly agents: PgAgentStorage
  readonly artifacts: PgArtifactStorage
  readonly aiUsage: AiUsageStorage
  readonly aiCosts: AiCostStorage
  readonly aiLimits: AiLimitStorage
  readonly actionRuns: PgActionRunStorage
  readonly pipelineRuns: PgPipelineRunStorage
  readonly workflowRuns: PgWorkflowRunStorage
  readonly syncRuns: PgSyncRunStorage
  readonly projectionRuns: PgProjectionRunStorage
  readonly timeseries: Storage["timeseries"]
  readonly webhookRuns: PgWebhookRunStorage
  readonly connectorConnections: PgConnectorConnectionStorage
  readonly shareGrants: PgShareGrantStorage
  readonly shareSessions: PgShareSessionStorage
  readonly fileUploadSessions: PgFileUploadSessionStorage
  readonly datasetIngest: PgDatasetIngestStorage
  readonly fileDownloadGrants: PgFileDownloadGrantStorage
  readonly hostedBranches: PgHostedBranchStorage
  readonly activity: PgActivityStorage
  readonly maintenanceHeartbeats: PgMaintenanceHeartbeatStorage
  readonly lakeRetentionRuns: PgLakeRetentionRunStorage
  readonly events: PgEventLogStorage
  readonly logs: PgLogStorage
  readonly jobs: PgJobStorage
  readonly wakeups: PgWorkWakeups
  private readonly notifications: PgNotifications
  private readonly statistics: PgStatisticsRefresh
  readonly migrators: readonly StorageMigrator[]

  private readonly sql: SQL
  /**
   * Renewals only (`renewPgLease`): one that waits for its row's lock would hold up the pool's short
   * work, and a pool full of long commits would let a lease run out under its own run.
   */
  private readonly leaseSql: SQL
  private readonly options: PostgresStorageOptions
  private readonly schemaName: string
  private readonly shutdownTimeoutSeconds: number
  /** The pool's connections: each operation holds one. */
  readonly maxConcurrentOperations: number
  private readonly transactionScope = new AsyncLocalStorage<boolean>()
  private readonly sortIndexes = new PgSortIndexCatalog()

  /**
   * Production's data at one moment, each branch a schema of its own; see `./branches`. A branch's
   * storage has none: branches are created from production only.
   */
  get branches(): Branches<PostgresStorage> | undefined {
    return this.#productionBranches
  }

  readonly #productionBranches: PgStorageBranches<PostgresStorage> | undefined

  /** Set only while `#openBranch` constructs a branch's storage. */
  static #opening: PgBranchSession | undefined

  constructor(options: PostgresStorageOptions) {
    const branch = PostgresStorage.#opening
    PostgresStorage.#opening = undefined

    if (
      options.maxConcurrentAggregates !== undefined &&
      (!Number.isSafeInteger(options.maxConcurrentAggregates) ||
        options.maxConcurrentAggregates < 1)
    )
      throw new Error("[SixbPg] maxConcurrentAggregates must be a positive integer")
    this.options = options
    this.schemaName = options.schemaName ?? "sixb"
    this.shutdownTimeoutSeconds = Math.max(
      1,
      Math.round((options.shutdownTimeoutMillis ?? 5000) / 1000)
    )
    const budget = readConnectionBudget()
    // In a process on a branch, production's storage only opens the branch (`createSixb`), and the
    // branch's storage takes the budget: one connection, let go a second after its last query.
    const opensTheBranchOnly = budget.onBranch && branch === undefined
    this.maxConcurrentOperations = opensTheBranchOnly ? 1 : resolvePoolSize(options.max, budget)

    const statementTimeoutMillis = resolveTimeoutMillis(
      options.statementTimeoutMillis,
      "statementTimeoutMillis"
    )
    const idleInTransactionSessionTimeoutMillis = resolveTimeoutMillis(
      options.idleInTransactionSessionTimeoutMillis,
      "idleInTransactionSessionTimeoutMillis"
    )
    resolveTimeoutMillis(options.connectTimeoutMillis, "connectTimeoutMillis")

    const client = {
      ...this.connectionOptions(),
      schemaName: this.schemaName,
      ...(options.idleTimeoutMillis !== undefined
        ? { idleTimeoutMillis: options.idleTimeoutMillis }
        : {}),
      ...(branch
        ? {
            // A branch's sessions never hold back production's vacuum for long, whatever
            // production allows its own.
            statementTimeoutMillis: Math.min(
              statementTimeoutMillis ?? Number.POSITIVE_INFINITY,
              PG_BRANCH_TIMEOUTS.statementMillis
            ),
            idleInTransactionSessionTimeoutMillis: Math.min(
              idleInTransactionSessionTimeoutMillis ?? Number.POSITIVE_INFINITY,
              PG_BRANCH_TIMEOUTS.idleInTransactionMillis
            ),
            branch: {
              role: branch.role,
              lockScope: branch.schema,
              ...(branch.transactionTimeout
                ? { transactionTimeoutMillis: PG_BRANCH_TIMEOUTS.transactionMillis }
                : {}),
            },
          }
        : {
            ...(statementTimeoutMillis !== undefined ? { statementTimeoutMillis } : {}),
            ...(idleInTransactionSessionTimeoutMillis !== undefined
              ? { idleInTransactionSessionTimeoutMillis }
              : {}),
          }),
      ...(options.prepare !== undefined ? { prepare: options.prepare } : {}),
    }
    this.sql = createPgClient({
      ...client,
      max: this.maxConcurrentOperations,
      ...(opensTheBranchOnly ? { idleTimeoutMillis: OPENS_THE_BRANCH_IDLE_MS } : {}),
    })
    limitLastingWork(this.sql, {
      connections: this.maxConcurrentOperations,
      aggregates: options.maxConcurrentAggregates,
    })
    this.leaseSql = createPgClient({ ...client, max: 1 })
    this.notifications = new PgNotifications(this.sql, this.schemaName)
    this.wakeups = new PgWorkWakeups(this.sql, this.notifications)
    shareConnections(this, { sql: this.sql, notifications: this.notifications })
    this.statistics = new PgStatisticsRefresh(this.sql)

    this.#productionBranches = branch
      ? undefined
      : new PgStorageBranches<PostgresStorage>({
          schemaName: this.schemaName,
          sql: this.sql,
          poolSize: this.maxConcurrentOperations,
          connect: (input) =>
            createPgClient({
              ...this.connectionOptions(),
              max: input.max,
              schemaName: input.schemaName,
              ...(input.branch
                ? { branch: { role: input.branch.role, lockScope: input.branch.schema } }
                : {}),
            }),
          executionsOn: (sql) =>
            createPostgresStores(sql, {
              sortIndexes: new PgSortIndexCatalog(),
              runOntologyOperation: (run, work) => runPgTransaction(sql, run, { work }),
              transactionContext: null,
              poolSize: this.maxConcurrentOperations,
            }).executions,
          open: (session) => PostgresStorage.#openBranch(this.options, session),
        })

    this.migrators = createPostgresStorageMigrators(this.sql, this.schemaName)
    const stores = createPostgresStores(this.sql, {
      sortIndexes: this.sortIndexes,
      runOntologyOperation: (run, work) => runPgTransaction(this.sql, run, { work }),
      transactionContext: null,
      poolSize: this.maxConcurrentOperations,
      leases: this.leaseSql,
    })
    const scope = createStorageOperationScope(
      async (run) => {
        this.assertRootOperationAvailable()
        return run()
      },
      () => this.assertRootOperationAvailable()
    )
    this.objects = createObjectOperationScope(stores.objects, scope)
    this.ontology = createOntologyOperationScope(stores.ontology, scope)
    this.auth = createAuthOperationScope(stores.auth, scope)
    this.executions = createOperationScopedFacade(stores.executions, scope)
    this.agents = createAgentOperationScope(stores.agents, scope)
    this.artifacts = createOperationScopedFacade(stores.artifacts, scope)
    this.aiUsage = createOperationScopedFacade(stores.aiUsage, scope)
    this.aiCosts = createOperationScopedFacade(stores.aiCosts, scope)
    this.aiLimits = createOperationScopedFacade(stores.aiLimits, scope)
    this.actionRuns = createOperationScopedFacade(stores.actionRuns, scope)
    this.pipelineRuns = createJoinableRunOperationScope(stores.pipelineRuns, scope)
    this.workflowRuns = createWorkflowRunOperationScope(stores.workflowRuns, scope)
    this.syncRuns = createJoinableRunOperationScope(stores.syncRuns, scope)
    this.projectionRuns = createOperationScopedFacade(stores.projectionRuns, scope)
    this.timeseries = createOperationScopedFacade(stores.timeseries, scope)
    this.webhookRuns = createOperationScopedFacade(stores.webhookRuns, scope)
    this.connectorConnections = createOperationScopedFacade(stores.connectorConnections, scope)
    this.shareGrants = createOperationScopedFacade(stores.shareGrants, scope)
    this.shareSessions = createOperationScopedFacade(stores.shareSessions, scope)
    this.fileUploadSessions = createOperationScopedFacade(stores.fileUploadSessions, scope)
    this.datasetIngest = createOperationScopedFacade(stores.datasetIngest, scope)
    this.fileDownloadGrants = createOperationScopedFacade(stores.fileDownloadGrants, scope)
    this.hostedBranches = createOperationScopedFacade(stores.hostedBranches, scope)
    this.activity = createOperationScopedFacade(stores.activity, scope)
    this.maintenanceHeartbeats = createOperationScopedFacade(stores.maintenanceHeartbeats, scope)
    this.lakeRetentionRuns = createOperationScopedFacade(stores.lakeRetentionRuns, scope)
    this.events = createEventLogOperationScope(
      new PgEventLogStorage(this.sql, () => this.notifications.announce("events")),
      scope
    )
    this.logs = createOperationScopedFacade(new PgLogStorage(this.sql), scope)
    this.jobs = createOperationScopedFacade(stores.jobs, scope)

    registerPostgresStorageTestingAdapter(
      this,
      (durationMs) => stores.connectorConnections.advanceTimeForTesting(durationMs),
      this.sql
    )
  }

  /**
   * How this storage reaches its database: every pool it opens, a branch's included, shares it.
   * Its connections carry the process's role, as `sixb workers`; a branch's carry the branch's.
   */
  private connectionOptions() {
    const { connectionString, host, port, database, user, password, connectTimeoutMillis, ssl } =
      this.options
    const applicationName = readApplicationName()
    return {
      ...(applicationName !== undefined ? { applicationName } : {}),
      ...(connectionString !== undefined ? { connectionString } : {}),
      ...(host !== undefined ? { host } : {}),
      ...(port !== undefined ? { port } : {}),
      ...(database !== undefined ? { database } : {}),
      ...(user !== undefined ? { user } : {}),
      ...(password !== undefined ? { password } : {}),
      ...(connectTimeoutMillis !== undefined ? { connectTimeoutMillis } : {}),
      ...(ssl !== undefined ? { ssl } : {}),
    }
  }

  static #openBranch(options: PostgresStorageOptions, session: PgBranchSession): PostgresStorage {
    PostgresStorage.#opening = session
    try {
      return new PostgresStorage({ ...options, schemaName: session.schema })
    } finally {
      PostgresStorage.#opening = undefined
    }
  }

  async ping(): Promise<void> {
    this.assertRootOperationAvailable()
    await this.sql`SELECT 1`
  }

  async transaction<T>(
    run: (tx: StorageTransaction) => Promise<T> | T,
    options: StorageTransactionOptions = {}
  ): Promise<T> {
    if (this.transactionScope.getStore()) {
      throwNestedStorageTransaction()
    }

    // The last attempt's: one that rolled back changed nothing.
    let changes: PgTableChanges | undefined
    let events: PgEventLogTransaction | undefined
    try {
      const result = await runPgTransaction(
        this.sql,
        async (client) => {
          let active = true
          changes = new PgTableChanges()
          events = new PgEventLogTransaction(client)
          const transactionContext: PgOntologyTransactionContext = {
            id: {},
            materializations: new ProviderMaterializationTransactionLifecycle(),
            changes,
            events,
            statisticsRefreshing: this.statistics.refreshing,
            active: true,
          }
          const txStorage = this.createTransactionStorage(client, transactionContext)
          const tx = createTransactionStorageProxy(txStorage, () => active)

          try {
            const result = await this.transactionScope.run(true, () => run(tx))
            transactionContext.materializations.assertCommittable()
            return result
          } finally {
            await txStorage.aiLimits.settleOperations()
            transactionContext.active = false
            txStorage.ontology.deactivateSessions()
            transactionContext.materializations.deactivate()
            active = false
          }
        },
        {
          isolation: options.isolation === "default" ? undefined : options.isolation,
          work: options.short ? "short" : "write",
        }
      )
      if (changes) this.statistics.committed(changes)
      if (events?.appended) this.notifications.announce("events")
      return result
    } catch (error) {
      throw asStorageTransactionConflict(error)
    }
  }

  async prepareObjectQueries(
    plan: ObjectQueryPreparationPlan
  ): Promise<ObjectQueryPreparationResult> {
    this.assertRootOperationAvailable()
    try {
      return await preparePgObjectQueries(this.sql, this.schemaName, plan)
    } finally {
      this.sortIndexes.invalidate()
    }
  }

  /** Build workload-specific indexes concurrently, after migrations, outside transactions. */
  async ensureObjectQueryIndexes(
    indexes: readonly PgObjectQueryIndex[]
  ): Promise<readonly string[]> {
    this.assertRootOperationAvailable()
    try {
      return await ensurePgObjectQueryIndexes(this.sql, this.schemaName, indexes)
    } finally {
      // Even a build that failed partway may have created some of them.
      this.sortIndexes.invalidate()
    }
  }

  /** Offline maintenance: STORED columns rewrite the objects table before concurrent index builds. */
  async prepareObjectTextCounts(
    indexes: readonly PgObjectTextCountIndex[]
  ): Promise<readonly string[]> {
    this.assertRootOperationAvailable()
    return preparePgObjectTextCounts(this.sql, this.schemaName, indexes)
  }

  private assertRootOperationAvailable(): void {
    if (!this.transactionScope.getStore()) return
    throw new StorageTransactionError(
      "[SixbPg] Root storage cannot be used inside a transaction callback; use the provided tx storage."
    )
  }

  /**
   * Close the connection pool. Should be called on shutdown.
   *
   * Stops accepting new queries and waits up to `shutdownTimeoutMillis` for in-flight
   * queries to finish before destroying connections.
   */
  async close(): Promise<void> {
    // Not waited for: closing the pool gives a refresh in progress as long as any other query.
    void this.statistics.stop()
    await this.#productionBranches?.close()
    this.notifications.close()
    await Promise.all([
      this.sql.end({ timeout: this.shutdownTimeoutSeconds }),
      this.leaseSql.end({ timeout: this.shutdownTimeoutSeconds }),
    ])
  }

  /**
   * Drop all Sixb tables and schema. Useful for test cleanup.
   * WARNING: This permanently deletes all data.
   */
  async dropSchema(): Promise<void> {
    await this.statistics.stop()
    await dropSchema(this.sql, this.schemaName)
  }

  private createTransactionStorage(
    client: PgStoreClient,
    transactionContext: PgOntologyTransactionContext
  ): StorageTransaction & {
    readonly ontology: PgOntologyStorage
    readonly aiLimits: PgAiLimitStorage
  } {
    return {
      ...createPostgresStores(client, {
        sortIndexes: this.sortIndexes,
        runOntologyOperation: async (run) => run(client),
        transactionContext,
        poolSize: 1,
      }),
      events: transactionContext.events,
      ping: async () => {
        await client`SELECT 1`
      },
      transaction: async <T>(): Promise<T> => {
        throwNestedStorageTransaction()
      },
    }
  }
}

function createPostgresStores(
  sql: PgStoreClient,
  options: {
    readonly runOntologyOperation: PgRootOperation
    readonly transactionContext: PgOntologyTransactionContext | null
    readonly poolSize: number
    /** Where lease renewals run, when not on `sql`. */
    readonly leases?: PgStoreClient
    readonly sortIndexes: PgSortIndexCatalog
  }
): PostgresStoreSet {
  const leases = options.leases ?? sql
  const auth = new PgAuthStorage({ sql })
  const shareGrants = new PgShareGrantStorage(sql)
  const shareSessions = new PgShareSessionStorage(sql)
  const executions = new PgExecutionStorage(sql, auth, shareSessions)
  return {
    objects: new PgObjectStorage(sql, options.sortIndexes),
    ontology: new PgOntologyStorage({
      sql,
      runRootOperation: options.runOntologyOperation,
      transactionContext: options.transactionContext,
      poolSize: options.poolSize,
    }),
    auth,
    executions,
    agents: new PgAgentStorage({ sql, executions, leases }),
    artifacts: new PgArtifactStorage(sql),
    aiUsage: new PgAiUsageStorage(sql),
    aiCosts: new PgAiCostStorage(sql),
    aiLimits: new PgAiLimitStorage(sql),
    actionRuns: new PgActionRunStorage(sql, executions),
    pipelineRuns: new PgPipelineRunStorage(sql, executions, leases),
    workflowRuns: new PgWorkflowRunStorage(sql, executions, leases),
    syncRuns: new PgSyncRunStorage(sql, executions, leases),
    projectionRuns: new PgProjectionRunStorage(sql, executions, leases),
    timeseries: new PgTimeseriesStorage(sql),
    webhookRuns: new PgWebhookRunStorage(sql, executions, leases),
    connectorConnections: new PgConnectorConnectionStorage(sql),
    shareGrants,
    shareSessions,
    fileUploadSessions: new PgFileUploadSessionStorage(sql),
    datasetIngest: new PgDatasetIngestStorage(sql),
    fileDownloadGrants: new PgFileDownloadGrantStorage(sql),
    hostedBranches: new PgHostedBranchStorage(sql),
    activity: new PgActivityStorage(sql),
    maintenanceHeartbeats: new PgMaintenanceHeartbeatStorage(sql),
    lakeRetentionRuns: new PgLakeRetentionRunStorage(sql),
    jobs: new PgJobStorage(sql, leases),
  }
}

interface PostgresStoreSet {
  readonly objects: PgObjectStorage
  readonly ontology: PgOntologyStorage
  readonly auth: PgAuthStorage
  readonly executions: PgExecutionStorage
  readonly agents: PgAgentStorage
  readonly artifacts: PgArtifactStorage
  readonly aiUsage: PgAiUsageStorage
  readonly aiCosts: PgAiCostStorage
  readonly aiLimits: PgAiLimitStorage
  readonly actionRuns: PgActionRunStorage
  readonly pipelineRuns: PgPipelineRunStorage
  readonly workflowRuns: PgWorkflowRunStorage
  readonly syncRuns: PgSyncRunStorage
  readonly projectionRuns: PgProjectionRunStorage
  readonly timeseries: PgTimeseriesStorage
  readonly webhookRuns: PgWebhookRunStorage
  readonly connectorConnections: PgConnectorConnectionStorage
  readonly shareGrants: PgShareGrantStorage
  readonly shareSessions: PgShareSessionStorage
  readonly fileUploadSessions: PgFileUploadSessionStorage
  readonly datasetIngest: PgDatasetIngestStorage
  readonly fileDownloadGrants: PgFileDownloadGrantStorage
  readonly hostedBranches: PgHostedBranchStorage
  readonly activity: PgActivityStorage
  readonly maintenanceHeartbeats: PgMaintenanceHeartbeatStorage
  readonly lakeRetentionRuns: PgLakeRetentionRunStorage
  readonly jobs: PgJobStorage
}

function resolveTimeoutMillis(value: number | undefined, label: string): number | undefined {
  if (value === undefined) {
    return undefined
  }

  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`[Sixb] PostgresStorage ${label} must be a non-negative finite number.`)
  }

  return Math.trunc(value)
}

export { migratePostgresStorage } from "./migrations"
