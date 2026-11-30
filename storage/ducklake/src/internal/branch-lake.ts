import { join } from "node:path"
import type { OpenLakeBranchInput } from "@sixb/core/lake-storage"
import { LakeStorageError } from "@sixb/core/lake-storage"
import type {
  DuckLakeBranchOptions,
  DuckLakePostgresPoolOptions,
  DuckLakeStorageOptions,
  PostgresDuckLakeCatalogOptions,
} from "../types"
import { BRANCH_DATA_PATH, BranchFilesEndpoint } from "./branch-files-endpoint"
import { ProductionFilesProxy } from "./production-files-proxy"
import { ProductionRoute, SliceToken } from "./production-route"

/**
 * DuckDB's PostgreSQL connections for a branch's catalog, per process: 3 at most, and a query that
 * finds them all taken waits for one rather than opening a fourth. A branch's role allows about 8
 * connections, shared with the objects' pool of 4, which leaves one for an operator; the import's
 * own attachments close before the catalog opens. Below 4, reads are paged rather than streamed
 * (README, "Read and Write Concurrency").
 */
export const BRANCH_POSTGRES_POOL: DuckLakePostgresPoolOptions = {
  maxConnections: 3,
  acquireMode: "wait",
  waitTimeoutMillis: 30_000,
  idleTimeoutMillis: 1_000,
  enableThreadLocalCache: false,
}

/**
 * The options of a project's lake opened on a branch: its DuckDB settings carry over; its catalog,
 * pool, data path and secrets are the branch's.
 */
export function branchLakeOptions(
  configured: DuckLakeStorageOptions,
  input: OpenLakeBranchInput
): DuckLakeStorageOptions {
  const {
    catalog: _catalog,
    dataPath: _dataPath,
    secrets: _secrets,
    postgresPool: _postgresPool,
    branch: _branch,
    ...settings
  } = configured

  return {
    ...settings,
    // The branch's DuckDB is its own, in memory, and writes; its catalog exists once imported.
    duckdb: { ...settings.duckdb, path: ":memory:" },
    readOnly: false,
    createIfNotExists: false,
    catalog: branchCatalogOptions(input.database),
    postgresPool: BRANCH_POSTGRES_POOL,
    branch: {
      slice: input.slice,
      sliceFilesUrl: input.production.sliceFilesUrl,
      branchFilesUrl: input.production.branchFilesUrl,
      token: input.production.token,
      cacheDirectory: input.cacheDirectory,
    },
  }
}

type SslMode = NonNullable<PostgresDuckLakeCatalogOptions["sslMode"]>

const SSL_MODES: ReadonlySet<string> = new Set<SslMode>([
  "disable",
  "allow",
  "prefer",
  "require",
  "verify-ca",
  "verify-full",
])

function isSslMode(value: string): value is SslMode {
  return SSL_MODES.has(value)
}

/** The branch's database URL, as the catalog options DuckLake attaches. */
function branchCatalogOptions(
  database: OpenLakeBranchInput["database"]
): PostgresDuckLakeCatalogOptions {
  let url: URL
  try {
    url = new URL(database.url)
  } catch {
    throw new LakeStorageError(
      "[SixbDuckLake] The branch's database is a postgres:// URL, such as 'postgres://user:password@host:5432/branch'."
    )
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new LakeStorageError(
      `[SixbDuckLake] The branch's database is a postgres:// URL; got a '${url.protocol}' one.`
    )
  }

  const parameters = Object.fromEntries(
    [...url.searchParams].filter(([name]) => name !== "sslmode")
  )
  const sslMode = url.searchParams.get("sslmode")
  if (sslMode !== null && !isSslMode(sslMode)) {
    throw new LakeStorageError(
      `[SixbDuckLake] The branch's database URL has sslmode '${sslMode}'; use one of ${[...SSL_MODES].join(", ")}.`
    )
  }

  return {
    type: "postgres",
    host: decodeURIComponent(url.hostname),
    database: decodeURIComponent(url.pathname.slice(1)) || "postgres",
    ...(url.port ? { port: Number(url.port) } : {}),
    ...(url.username ? { user: decodeURIComponent(url.username) } : {}),
    ...(url.password ? { password: decodeURIComponent(url.password) } : {}),
    ...(sslMode ? { sslMode } : {}),
    applicationName: "sixb-branch-lake",
    connectTimeoutSeconds: 10,
    metadataSchema: database.schema,
    parameters,
  }
}

/**
 * What a branch's lake reaches production through: a loopback proxy for the files the slice reads
 * and a loopback S3 endpoint for the files the branch writes, both with the slice token, and
 * each behind a secret only this process knows.
 */
export class BranchLake {
  private readonly productionFiles: ProductionFilesProxy
  private readonly branchFiles: BranchFilesEndpoint

  constructor(readonly options: DuckLakeBranchOptions) {
    const token = new SliceToken(options.token)
    this.productionFiles = new ProductionFilesProxy(
      new ProductionRoute(options.sliceFilesUrl, token, "sliceFilesUrl"),
      options.cacheDirectory
    )
    this.branchFiles = new BranchFilesEndpoint(
      new ProductionRoute(options.branchFilesUrl, token, "branchFilesUrl"),
      join(options.cacheDirectory, "branch-files")
    )
  }

  /** The secrets DuckDB reaches production with, starting the loopback servers if needed. */
  secretSql(): readonly string[] {
    return [this.productionFiles.secretSql(), this.branchFiles.secretSql()]
  }

  async close(): Promise<void> {
    const closed = await Promise.allSettled([
      this.productionFiles.close(),
      this.branchFiles.close(),
    ])
    const failed = closed.find((outcome) => outcome.status === "rejected")
    if (failed) throw failed.reason
  }
}

/** A branch's options as the provider runs them: a PostgreSQL catalog, and its own data path. */
export function normalizeBranchOptions(options: DuckLakeStorageOptions): DuckLakeStorageOptions {
  if (options.branch === undefined) return options

  if (options.catalog.type !== "postgres" || options.catalog.metadataSchema === undefined) {
    throw new LakeStorageError(
      "[SixbDuckLake] A branch's lake keeps its catalog in a PostgreSQL schema of its own: open it with lakeStorage.openBranch(...)."
    )
  }
  if (options.dataPath !== undefined && options.dataPath !== BRANCH_DATA_PATH) {
    throw new LakeStorageError(
      "[SixbDuckLake] A branch's lake keeps its files in production's storage, through production: leave its dataPath unset."
    )
  }

  return { ...options, dataPath: BRANCH_DATA_PATH }
}
