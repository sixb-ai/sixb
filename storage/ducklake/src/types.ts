/**
 * DuckLake catalog connection settings.
 *
 * The catalog stores DuckLake metadata. Physical table data still lives under
 * `dataPath` and is managed by DuckLake, not by Sixb sidecar tables.
 */
export type DuckLakeCatalogOptions =
  | { readonly type: "duckdb"; readonly path: string }
  | { readonly type: "sqlite"; readonly path: string }
  | PostgresDuckLakeCatalogOptions
  | QuackDuckLakeCatalogOptions
  /** Escape hatch for DuckLake catalog URI forms Sixb does not model yet. */
  | {
      readonly type: "custom"
      readonly uri: string
      readonly extensions?: readonly string[]
      readonly metadataParameters?: Readonly<Record<string, string>>
    }

/**
 * Friendly PostgreSQL catalog settings.
 *
 * The provider renders these to the libpq string required by DuckLake. Use
 * `custom` for raw DuckLake catalog URIs that need unsupported options.
 */
export interface PostgresDuckLakeCatalogOptions {
  readonly type: "postgres"
  readonly host: string
  readonly database: string
  readonly port?: number
  readonly user?: string
  readonly password?: string
  readonly sslMode?: "disable" | "allow" | "prefer" | "require" | "verify-ca" | "verify-full"
  readonly applicationName?: string
  readonly connectTimeoutSeconds?: number
  readonly metadataSchema?: string
  readonly parameters?: Readonly<Record<string, string | number | boolean>>
}

/**
 * A catalog in a DuckDB database that a Quack server shares over the network (README, "Quack
 * catalog"). The server must have the `ducklake` extension loaded; it runs each commit itself.
 */
export interface QuackDuckLakeCatalogOptions {
  readonly type: "quack"
  /** Connections to any host but `localhost` use HTTPS. */
  readonly host: string
  /** Default: 9494, Quack's. */
  readonly port?: number
  /** The token the server was started with. */
  readonly token: string
}

/**
 * Runtime settings for the embedded DuckDB process that loads DuckLake.
 */
export interface DuckDbRuntimeOptions {
  readonly path?: string
  /**
   * DuckDB settings, applied over the provider's defaults. The provider sets `memory_limit` to 60%
   * of the memory this process may use (DuckDB: 80% of the host's; README, "Memory"), `threads` to
   * the cores, at most one per 256 MiB of that limit (DuckDB: the cores),
   * `allocator_background_threads` to `"true"` (DuckDB: false) and
   * `allocator_bulk_deallocation_flush_threshold` to `"32MB"` (DuckDB: 512 MB); everything else is
   * DuckDB's default.
   */
  readonly config?: Readonly<Record<string, string>>
  /**
   * After this long without DuckDB work, drop DuckDB's cache of remote files and hand the memory
   * DuckDB freed back to the system. The next read fetches remote files again. `false` keeps the
   * cache until the process ends. Default: 60000.
   */
  readonly releaseMemoryAfterIdleMs?: number | false
  /**
   * How many bytes the copies of the catalog DuckLake caches, one per schema version it reads, may
   * grow by before the provider detaches the catalog, which frees them; the next operation attaches
   * it again. `false` keeps them until DuckDB's `memory_limit` is reached. They stay while a
   * branch is being copied. A catalog in a DuckDB file detaches after every operation and ignores
   * this. Default: 67108864 (64 MiB).
   */
  readonly maxCatalogCacheBytes?: number | false
}

/**
 * DuckDB PostgreSQL extension pool settings for a Postgres-backed DuckLake
 * metadata catalog.
 */
export interface DuckLakePostgresPoolOptions {
  readonly maxConnections?: number
  readonly waitTimeoutMillis?: number
  readonly maxLifetimeMillis?: number
  readonly idleTimeoutMillis?: number
  readonly enableThreadLocalCache?: boolean
  readonly enableReaperThread?: boolean
  readonly healthCheckQuery?: string
}

/**
 * Common CREATE SECRET options shared by DuckDB object-store integrations.
 */
interface BaseSecretOptions {
  readonly name?: string
  readonly persistent?: boolean
  readonly scope?: string
}

/**
 * Shared options for DuckDB secrets that use the S3-compatible HTTPFS layer.
 *
 * R2 and GCS are modeled as first-class DuckDB secret types, but they still use
 * the same S3 API client under the hood.
 */
interface S3ApiSecretOptions extends BaseSecretOptions {
  readonly provider?: "config" | "credential_chain"
  readonly keyId?: string
  readonly secret?: string
  readonly sessionToken?: string
  readonly region?: string
  readonly endpoint?: string
  readonly urlStyle?: "path" | "vhost"
  readonly useSsl?: boolean
  readonly verifySsl?: boolean
  readonly chain?: string
  readonly profile?: string
}

export interface S3SecretOptions extends S3ApiSecretOptions {
  readonly type: "s3"
  readonly kmsKeyId?: string
  readonly requesterPays?: boolean
}

export interface R2SecretOptions extends S3ApiSecretOptions {
  readonly type: "r2"
  readonly accountId?: string
}

export interface GcsSecretOptions extends S3ApiSecretOptions {
  readonly type: "gcs"
}

export interface AzureSecretOptions extends BaseSecretOptions {
  readonly type: "azure"
  readonly connectionString?: string
  readonly accountName?: string
  readonly accountKey?: string
  readonly tenantId?: string
  readonly clientId?: string
  readonly clientSecret?: string
}

export type DuckDbSecretOptions =
  | S3SecretOptions
  | R2SecretOptions
  | GcsSecretOptions
  | AzureSecretOptions

/**
 * Public provider configuration for `new DuckLakeStorage(...)`.
 *
 * Defaults:
 * - `alias`: "sixb_lake"
 * - `createIfNotExists`: true
 * - `readOnly`: false
 * - `duckdb.path`: ":memory:"
 */
export interface DuckLakeStorageOptions {
  readonly catalog: DuckLakeCatalogOptions
  readonly dataPath?: string
  readonly alias?: string
  readonly duckdb?: DuckDbRuntimeOptions
  readonly postgresPool?: DuckLakePostgresPoolOptions
  /**
   * How many lake operations run side by side on a PostgreSQL catalog, each on its own DuckDB
   * connection: writes, SQL transforms, metadata reads and pages of rows. Further ones wait their
   * turn. Every other catalog runs one at a time. Default: the cores, at most 4, one per 256 MiB of
   * DuckDB's `memory_limit`, one per two of `postgresPool.maxConnections` when it is set, and no
   * more than the process's connection budget gives the lake (README, "Runtime and Connections").
   * With `SIXB_DB_CONNECTIONS` set, more than 4 is refused: leave it unset to run more.
   */
  readonly maxConcurrentOperations?: number
  readonly secrets?: readonly DuckDbSecretOptions[]
  /**
   * SQL run once when DuckDB starts, after DuckLake and the catalog's extensions load and before
   * ATTACH. What it sets for its connection (`SET`, `USE`, `SET VARIABLE`) is set on every
   * connection the provider opens. Nothing else it creates may be `TEMP`: no other connection
   * would see it.
   */
  readonly setupSql?: readonly string[]
  readonly createIfNotExists?: boolean
  readonly readOnly?: boolean
}
