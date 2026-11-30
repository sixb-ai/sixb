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
 * Runtime settings for the embedded DuckDB process that loads DuckLake.
 */
export interface DuckDbRuntimeOptions {
  readonly path?: string
  /**
   * DuckDB settings, applied over the provider's defaults. The provider sets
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
}

/**
 * DuckDB PostgreSQL extension pool settings for a Postgres-backed DuckLake
 * metadata catalog.
 */
export interface DuckLakePostgresPoolOptions {
  readonly maxConnections?: number
  /**
   * What a query does when every connection is taken: `"force"` opens another (DuckDB's default),
   * `"wait"` waits up to `waitTimeoutMillis`, `"try"` fails at once.
   */
  readonly acquireMode?: "force" | "wait" | "try"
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
 * A branch's lake, as `openBranch` opens it (see the README, "Branches"): its catalog is the slice
 * production cut, imported into the branch's PostgreSQL catalog the first time; production serves
 * the files the slice reads and keeps the ones the branch writes.
 */
export interface DuckLakeBranchOptions {
  /** The slice's local file. Called only to import it into a catalog that has none yet. */
  readonly slice: () => string | Promise<string>
  /** Production's route for the slice's files: its API origin and `/api/lake/slice-files/`. */
  readonly sliceFilesUrl: string
  /** Production's route for the branch's own files: its API origin and `/api/lake/branch-files/`. */
  readonly branchFilesUrl: string
  /** The slice's token. Called again when production answers that the last one expired. */
  readonly token: () => string | Promise<string>
  /**
   * This machine's directory for the lake: production's files cached by name, kept across restarts
   * and never evicted, and uploads staged. One process at a time.
   */
  readonly cacheDirectory: string
}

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
  /** Maximum native streaming readers per provider; extra reads use pages. Default: 4. */
  readonly maxStreamingReads?: number
  readonly secrets?: readonly DuckDbSecretOptions[]
  /** Runs after DuckLake/catalog extensions load and before ATTACH. */
  readonly setupSql?: readonly string[]
  readonly createIfNotExists?: boolean
  readonly readOnly?: boolean
  /**
   * Set by `openBranch` on a branch's lake. The catalog is the branch's PostgreSQL schema, and the
   * provider sets the data path: production keeps the branch's files.
   */
  readonly branch?: DuckLakeBranchOptions
}
