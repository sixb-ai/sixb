// Keep SQL module declarations visible to downstream workspaces that typecheck this package from
// source.
/// <reference path="./sql.d.ts" />

import { Database } from "bun:sqlite"
import { AsyncLocalStorage } from "node:async_hooks"
import type {
  MigrationCapableStorage,
  Storage,
  StorageMigrator,
  StorageTransaction,
  StorageTransactionOptions,
} from "@sixb/core"
import { ProviderMaterializationTransactionLifecycle } from "@sixb/core/internal/ontology-storage-provider"
import {
  announceReadyWork,
  createTransactionStorageProxy,
  InProcessWakeups,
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
  type EventLogTransaction,
  type ShareGrantStorage,
  type ShareSessionStorage,
  StorageTransactionError,
  type WorkWakeups,
} from "@sixb/core/storage"
import { SqliteActionRunStorage } from "./action-run-storage"
import { SqliteActivityStorage } from "./activity-storage"
import { SqliteAgentStorage } from "./agents"
import { SqliteAiCostStorage } from "./ai-cost-storage"
import { SqliteAiLimitStorage } from "./ai-limit-storage"
import { SqliteAiUsageStorage } from "./ai-usage-storage"
import { SqliteArtifactStorage } from "./artifact-storage"
import { SqliteAuthStorage } from "./auth-storage"
import { SqliteStorageBranches } from "./branches"
import { SqliteConnectorConnectionStorage } from "./connector-connection-storage"
import { SqliteDatasetIngestStorage } from "./dataset-ingest-storage"
import { SqliteEventLogStorage } from "./event-log-storage"
import { SqliteExecutionStorage } from "./execution-storage"
import { SqliteFileDownloadGrantStorage } from "./file-download-grant-storage"
import { SqliteFileUploadSessionStorage } from "./file-upload-session-storage"
import { SqliteJobStorage } from "./job-storage"
import { SqliteLakeRetentionRunStorage } from "./lake-retention-run-storage"
import { SqliteLogStorage } from "./log-storage"
import { SqliteMaintenanceHeartbeatStorage } from "./maintenance-heartbeat-storage"
import { createSqliteStorageMigrators, sqliteStoragePath } from "./migrations"
import { SqliteObjectStorage } from "./objects"
import { SqliteOntologyStorage, type SqliteOntologyTransactionContext } from "./ontology-storage"
import { SqlitePipelineRunStorage } from "./pipeline-run-storage"
import { SqliteProjectionRunStorage } from "./projection-run-storage"
import { SqliteShareGrantStorage } from "./share-grant-storage"
import { SqliteShareSessionStorage } from "./share-session-storage"
import { SqliteSyncRunStorage } from "./sync-run-storage"
import { registerSqliteStorageTestingAdapter } from "./testing"
import { SqliteTimeseriesStorage } from "./timeseries-storage"
import {
  closeSqliteStoreConnection,
  openSqliteStoreConnection,
  runImmediateTransactionAsync,
  type SqliteStoreConnection,
} from "./transactions"
import { SqliteWebhookRunStorage } from "./webhook-run-storage"
import { SqliteWorkflowRunStorage } from "./workflow-run-storage"

export interface SqliteStorageOptions {
  /** Directory path for the SQLite storage database. */
  path?: string
}

/**
 * SQLite storage provider for Sixb.
 *
 * Bundles object, timeseries, auth, execution, AI accounting, sync run, pipeline run, projection
 * run, workflow run, webhook run, and connector connection storage backed by SQLite.
 *
 * Usage:
 * ```ts
 * const storage = new SqliteStorage({ path: ".sixb" })
 *
 * export const sixb = createSixb({
 *   broker: new InMemoryBroker(),
 *   storage,
 * })
 * ```
 */
export class SqliteStorage implements MigrationCapableStorage {
  readonly objects: Storage["objects"]
  readonly ontology: SqliteOntologyStorage
  readonly auth: SqliteAuthStorage
  readonly executions: SqliteExecutionStorage
  readonly agents: SqliteAgentStorage
  readonly artifacts: SqliteArtifactStorage
  readonly aiUsage: AiUsageStorage
  readonly aiCosts: AiCostStorage
  readonly aiLimits: AiLimitStorage
  readonly actionRuns: SqliteActionRunStorage
  readonly pipelineRuns: SqlitePipelineRunStorage
  readonly syncRuns: SqliteSyncRunStorage
  readonly projectionRuns: SqliteProjectionRunStorage
  readonly workflowRuns: SqliteWorkflowRunStorage
  readonly timeseries: Storage["timeseries"]
  readonly webhookRuns: SqliteWebhookRunStorage
  readonly shareGrants: ShareGrantStorage
  readonly shareSessions: ShareSessionStorage
  readonly connectorConnections: SqliteConnectorConnectionStorage
  readonly fileUploadSessions: SqliteFileUploadSessionStorage
  readonly datasetIngest: SqliteDatasetIngestStorage
  readonly fileDownloadGrants: SqliteFileDownloadGrantStorage
  readonly maintenanceHeartbeats: SqliteMaintenanceHeartbeatStorage
  readonly lakeRetentionRuns: SqliteLakeRetentionRunStorage
  readonly events: SqliteEventLogStorage
  readonly logs: SqliteLogStorage
  readonly jobs: SqliteJobStorage
  readonly activity: SqliteActivityStorage
  private readonly ownWakeups = new InProcessWakeups()
  readonly wakeups: WorkWakeups = this.ownWakeups
  readonly migrators: readonly StorageMigrator[]

  private readonly basePath: string | undefined
  private readonly connection: SqliteStoreConnection
  private readonly readConnection: SqliteStoreConnection
  private readonly transactionScope = new AsyncLocalStorage<{ active: boolean }>()
  private transactionTail: Promise<void> = Promise.resolve()

  /**
   * Production's data at one moment, each branch a database of its own; see `./branches`. A
   * branch's storage has none: branches are created from production only.
   */
  get branches(): Branches<SqliteStorage> | undefined {
    return this.#productionBranches
  }

  readonly #productionBranches: SqliteStorageBranches<SqliteStorage> | undefined

  /** Set only while `#openBranch` constructs a branch's storage. */
  static #opening: { readonly db?: Database } | undefined

  constructor(options: SqliteStorageOptions = {}) {
    const branch = SqliteStorage.#opening
    SqliteStorage.#opening = undefined

    const path = options.path ? sqliteStoragePath(options.path) : undefined
    this.basePath = options.path
    this.connection = branch?.db
      ? { db: branch.db, ownsConnection: true }
      : openSqliteStoreConnection({ path })
    if (path) {
      this.connection.db.run("PRAGMA journal_mode = WAL")

      // SQLite creates the -wal and -shm files on a connection's first read, not on the pragma,
      // and a read-only connection cannot create them. Without this read, a process alone on the
      // file that reads before it writes, such as `sixb check` or `sixb run`, gets SQLITE_CANTOPEN.
      this.connection.db.query("SELECT count(*) FROM sqlite_master").get()

      this.readConnection = openSqliteStoreConnection({ path, readonly: true })
    } else {
      this.readConnection = this.connection
    }

    const stores = createSqliteStores(this.connection, {
      runOntologyOperation: async (run) => run(),
      transactionContext: null,
    })
    announceReadyWork(stores, this.ownWakeups)

    const assertRootOperationAvailable = () => this.assertRootOperationAvailable()
    const scope = createStorageOperationScope(
      (run) => this.runRootStorageOperation(run),
      assertRootOperationAvailable
    )
    const ontologyScope = createStorageOperationScope(
      (run) => this.runRootOntologyOperation(run),
      assertRootOperationAvailable
    )
    const readScope = path
      ? createStorageOperationScope(async (run) => {
          this.assertRootOperationAvailable()
          return run()
        }, assertRootOperationAvailable)
      : scope
    const readObjects = path
      ? new SqliteObjectStorage({ connection: this.readConnection })
      : stores.objects
    const readTimeseries = path
      ? new SqliteTimeseriesStorage({ connection: this.readConnection })
      : stores.timeseries
    this.objects = createObjectOperationScope(readObjects, readScope)
    this.ontology = createOntologyOperationScope(stores.ontology, ontologyScope)
    this.auth = createAuthOperationScope(stores.auth, scope)
    this.executions = createOperationScopedFacade(stores.executions, scope)
    this.agents = createAgentOperationScope(stores.agents, scope)
    this.artifacts = createOperationScopedFacade(stores.artifacts, scope)
    this.aiUsage = createOperationScopedFacade(stores.aiUsage, scope)
    this.aiCosts = createOperationScopedFacade(stores.aiCosts, scope)
    this.aiLimits = createOperationScopedFacade(stores.aiLimits, scope)
    this.actionRuns = createOperationScopedFacade(stores.actionRuns, scope)
    this.pipelineRuns = createJoinableRunOperationScope(stores.pipelineRuns, scope)
    this.timeseries = createOperationScopedFacade(readTimeseries, readScope)
    this.syncRuns = createJoinableRunOperationScope(stores.syncRuns, scope)
    this.projectionRuns = createOperationScopedFacade(stores.projectionRuns, scope)
    this.workflowRuns = createWorkflowRunOperationScope(stores.workflowRuns, scope)
    this.webhookRuns = createOperationScopedFacade(stores.webhookRuns, scope)
    this.shareGrants = createOperationScopedFacade(stores.shareGrants, scope)
    this.shareSessions = createOperationScopedFacade(stores.shareSessions, scope)
    this.connectorConnections = createOperationScopedFacade(stores.connectorConnections, scope)
    this.fileUploadSessions = createOperationScopedFacade(stores.fileUploadSessions, scope)
    this.datasetIngest = createOperationScopedFacade(stores.datasetIngest, scope)
    this.fileDownloadGrants = createOperationScopedFacade(stores.fileDownloadGrants, scope)
    this.maintenanceHeartbeats = createOperationScopedFacade(stores.maintenanceHeartbeats, scope)
    this.lakeRetentionRuns = createOperationScopedFacade(stores.lakeRetentionRuns, scope)
    this.events = createEventLogOperationScope(stores.events, scope)
    this.logs = createOperationScopedFacade(new SqliteLogStorage(this.connection), scope)
    this.jobs = createOperationScopedFacade(stores.jobs, scope)
    this.activity = createOperationScopedFacade(stores.activity, scope)
    this.migrators = options.path ? createSqliteStorageMigrators(options.path) : []

    this.#productionBranches = branch
      ? undefined
      : new SqliteStorageBranches<SqliteStorage>({
          basePath: this.basePath,
          copyTo: (file) => this.copyTo(file),
          copyInMemory: () =>
            this.withTransactionLock(async () =>
              Database.deserialize(this.connection.db.serialize())
            ),
          executionsOn: (db) =>
            createSqliteStores(
              { db, ownsConnection: false },
              { runOntologyOperation: async (run) => run(), transactionContext: null }
            ).executions,
          open: (target) => SqliteStorage.#openBranch(target),
        })
    registerSqliteStorageTestingAdapter(this, {
      advanceConnectorConnectionTime: (durationMs) =>
        stores.connectorConnections.advanceTimeForTesting(durationMs),
      db: this.connection.db,
    })
  }

  async ping(): Promise<void> {
    this.assertRootOperationAvailable()
    if (this.readConnection !== this.connection) {
      this.readConnection.db.query("SELECT 1").get()
      return
    }
    await this.runRootStorageOperation(() => {
      this.connection.db.query("SELECT 1").get()
    })
  }

  /**
   * The `isolation` option is intentionally ignored. SQLite runs every write transaction through
   * one connection serialized by {@link withTransactionLock} and a `BEGIN IMMEDIATE`, so there is no
   * concurrent writer to isolate against. File-backed object and timeseries reads use a separate WAL
   * snapshot connection; Postgres is where `isolation: "serializable"` maps to a real isolation level.
   */
  async transaction<T>(
    run: (tx: StorageTransaction) => Promise<T> | T,
    _options: StorageTransactionOptions = {}
  ): Promise<T> {
    if (this.transactionScope.getStore()) {
      throwNestedStorageTransaction()
    }

    const transact = async () => {
      let active = true
      const scope = { active: true }
      const transactionContext: SqliteOntologyTransactionContext = {
        id: {},
        materializations: new ProviderMaterializationTransactionLifecycle(),
        active: true,
      }
      const txStorage = this.createTransactionStorage(transactionContext)
      const tx = createTransactionStorageProxy(txStorage, () => active)

      try {
        return await runImmediateTransactionAsync(this.connection.db, () =>
          this.transactionScope.run(scope, async () => {
            try {
              const result = await run(tx)
              transactionContext.materializations.assertCommittable()
              return result
            } finally {
              scope.active = false
              transactionContext.active = false
              txStorage.ontology.deactivateSessions()
              transactionContext.materializations.deactivate()
            }
          })
        )
      } finally {
        active = false
      }
    }

    return this.withTransactionLock(() => this.ownWakeups.afterCommit(transact))
  }

  close(): void {
    this.#productionBranches?.close()
    if (this.readConnection !== this.connection) closeSqliteStoreConnection(this.readConnection)
    closeSqliteStoreConnection(this.connection)
  }

  /**
   * A consistent copy of this database in `file`, read on a connection of its own: a WAL read
   * transaction keeps the file as it was when the copy began, whatever is written meanwhile.
   */
  private async copyTo(file: string): Promise<void> {
    if (!this.basePath) throw new Error("[SixbSqlite] A storage in memory has no file to copy.")

    const connection = openSqliteStoreConnection({
      path: sqliteStoragePath(this.basePath),
      readonly: true,
    })
    try {
      connection.db.run("VACUUM INTO ?", [file])
    } finally {
      closeSqliteStoreConnection(connection)
    }
  }

  static #openBranch(target: { readonly path: string } | { readonly db: Database }): SqliteStorage {
    SqliteStorage.#opening = "db" in target ? { db: target.db } : {}
    try {
      return new SqliteStorage("path" in target ? { path: target.path } : {})
    } finally {
      SqliteStorage.#opening = undefined
    }
  }

  private createTransactionStorage(
    transactionContext: SqliteOntologyTransactionContext
  ): StorageTransaction & { readonly ontology: SqliteOntologyStorage } {
    const stores = createSqliteStores(
      {
        db: this.connection.db,
        ownsConnection: false,
      },
      {
        runOntologyOperation: async (run) => run(),
        transactionContext,
      }
    )
    announceReadyWork(stores, this.ownWakeups)

    return {
      ...stores,
      events: eventLogTransaction(stores.events),
      ping: async () => {
        this.connection.db.query("SELECT 1").get()
      },
      transaction: async <T>(): Promise<T> => {
        throwNestedStorageTransaction()
      },
    }
  }

  private runRootStorageOperation<T>(run: () => Promise<T> | T): Promise<T> {
    this.assertRootOperationAvailable()
    return this.withTransactionLock(async () => run())
  }

  private runRootOntologyOperation<T>(run: () => Promise<T> | T): Promise<T> {
    this.assertRootOperationAvailable()
    return this.withTransactionLock(() => runImmediateTransactionAsync(this.connection.db, run))
  }

  private assertRootOperationAvailable(): void {
    if (!this.transactionScope.getStore()?.active) return
    throw new StorageTransactionError(
      "[SixbSqlite] Root storage cannot be used inside a transaction callback; use the provided tx storage."
    )
  }

  private async withTransactionLock<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.transactionTail
    let release!: () => void
    this.transactionTail = new Promise<void>((resolve) => {
      release = resolve
    })

    await previous
    try {
      return await run()
    } finally {
      release()
    }
  }
}

function createSqliteStores(
  connection: SqliteStoreConnection,
  options: {
    readonly runOntologyOperation: <T>(run: () => Promise<T> | T) => Promise<T>
    readonly transactionContext: SqliteOntologyTransactionContext | null
  }
): SqliteStoreSet {
  const auth = new SqliteAuthStorage({ connection })
  const shareGrants = new SqliteShareGrantStorage({ connection })
  const shareSessions = new SqliteShareSessionStorage({ connection })
  const executions = new SqliteExecutionStorage(connection.db, auth, shareSessions)
  const events = new SqliteEventLogStorage(connection)
  return {
    objects: new SqliteObjectStorage({ connection }),
    ontology: new SqliteOntologyStorage({
      db: connection.db,
      runRootOperation: options.runOntologyOperation,
      transactionContext: options.transactionContext,
      events: eventLogTransaction(events),
    }),
    auth,
    executions,
    agents: new SqliteAgentStorage({ connection, executions }),
    artifacts: new SqliteArtifactStorage(connection),
    aiUsage: new SqliteAiUsageStorage({ connection }),
    aiCosts: new SqliteAiCostStorage(connection),
    aiLimits: new SqliteAiLimitStorage({ connection }),
    actionRuns: new SqliteActionRunStorage({ connection, executions }),
    pipelineRuns: new SqlitePipelineRunStorage({ connection, executions }),
    timeseries: new SqliteTimeseriesStorage({ connection }),
    syncRuns: new SqliteSyncRunStorage({ connection, executions }),
    projectionRuns: new SqliteProjectionRunStorage({ connection, executions }),
    workflowRuns: new SqliteWorkflowRunStorage({ connection, executions }),
    webhookRuns: new SqliteWebhookRunStorage({ connection, executions }),
    shareGrants,
    shareSessions,
    connectorConnections: new SqliteConnectorConnectionStorage(connection),
    fileUploadSessions: new SqliteFileUploadSessionStorage(connection),
    datasetIngest: new SqliteDatasetIngestStorage(connection),
    fileDownloadGrants: new SqliteFileDownloadGrantStorage(connection),
    maintenanceHeartbeats: new SqliteMaintenanceHeartbeatStorage(connection),
    lakeRetentionRuns: new SqliteLakeRetentionRunStorage(connection),
    events,
    jobs: new SqliteJobStorage(connection),
    activity: new SqliteActivityStorage(connection),
  }
}

interface SqliteStoreSet {
  readonly objects: SqliteObjectStorage
  readonly ontology: SqliteOntologyStorage
  readonly auth: SqliteAuthStorage
  readonly executions: SqliteExecutionStorage
  readonly agents: SqliteAgentStorage
  readonly artifacts: SqliteArtifactStorage
  readonly aiUsage: SqliteAiUsageStorage
  readonly aiCosts: SqliteAiCostStorage
  readonly aiLimits: SqliteAiLimitStorage
  readonly actionRuns: SqliteActionRunStorage
  readonly pipelineRuns: SqlitePipelineRunStorage
  readonly syncRuns: SqliteSyncRunStorage
  readonly projectionRuns: SqliteProjectionRunStorage
  readonly workflowRuns: SqliteWorkflowRunStorage
  readonly timeseries: SqliteTimeseriesStorage
  readonly webhookRuns: SqliteWebhookRunStorage
  readonly shareGrants: SqliteShareGrantStorage
  readonly shareSessions: SqliteShareSessionStorage
  readonly connectorConnections: SqliteConnectorConnectionStorage
  readonly fileUploadSessions: SqliteFileUploadSessionStorage
  readonly datasetIngest: SqliteDatasetIngestStorage
  readonly fileDownloadGrants: SqliteFileDownloadGrantStorage
  readonly maintenanceHeartbeats: SqliteMaintenanceHeartbeatStorage
  readonly lakeRetentionRuns: SqliteLakeRetentionRunStorage
  readonly events: SqliteEventLogStorage
  readonly jobs: SqliteJobStorage
  readonly activity: SqliteActivityStorage
}

export { migrateSqliteStorage } from "./migrations"

/** The log as a transaction writes it: only `append`, which says nothing of where it will be. */
function eventLogTransaction(events: SqliteEventLogStorage): EventLogTransaction {
  return {
    append: async (input) => {
      await events.append(input)
    },
  }
}
