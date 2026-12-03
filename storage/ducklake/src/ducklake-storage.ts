import type { DatasetDefinition, DatasetRow, LakeStorageWithSql, MergeChange } from "@sixb/core"
import type {
  BeginDatasetMergeInput,
  BeginDatasetWriteInput,
  BranchEndpoint,
  DatasetCatalogState,
  DatasetChanges,
  DatasetVersion,
  LakeMaintenance,
  LakeMergeSession,
  LakeWriteSession,
  LatestVersionsSince,
  ListLatestVersionsSinceInput,
  ReadDatasetChangesInput,
  ReadDatasetRowsInput,
} from "@sixb/core/lake-storage"
import { branchDataPathOf, canBranch, DuckLakeBranches } from "./internal/ducklake-branches"
import { DuckLakeChangeReader } from "./internal/ducklake-change-reader"
import { DuckLakeCompaction } from "./internal/ducklake-compaction"
import { DuckLakeConnectionManager } from "./internal/ducklake-connection-manager"
import { DuckLakeDatasetCatalog } from "./internal/ducklake-dataset-catalog"
import { DuckLakeMaintenance } from "./internal/ducklake-maintenance"
import { DuckLakeRowReader } from "./internal/ducklake-row-reader"
import { DuckLakeSnapshotReader } from "./internal/ducklake-snapshot-reader"
import { DuckLakeSqlExecutor } from "./internal/ducklake-sql-executor"
import { DuckLakeWriteCoordinator } from "./internal/ducklake-write-coordinator"
import { assertDuckDbHoldsChanges } from "./internal/value-limits"
import type { DuckLakeStorageOptions } from "./types"

/**
 * DuckLake-backed implementation of Sixb's LakeStorage API.
 *
 * The public surface stays aligned with core LakeStorage while DuckLake owns
 * physical tables, schemas, snapshots, and transactions behind the provider.
 * Sixb-specific metadata is only used to reconstruct DatasetVersion shape.
 */
export class DuckLakeStorage implements LakeStorageWithSql<"duckdb"> {
  readonly standard = { id: "ducklake", version: "1.0" } as const
  readonly recordsLineage = true
  readonly sql: DuckLakeSqlExecutor
  readonly maintenance: LakeMaintenance
  /**
   * Branches of this lake: each a copy of its catalog that reads its files and writes its own
   * (README, "Branches"). Set on a PostgreSQL or DuckDB-file catalog; a branch has none.
   */
  readonly branches: DuckLakeBranches<DuckLakeStorage> | undefined
  /** Where it connects, so a branch's sandbox may reach it. */
  readonly endpoints: readonly BranchEndpoint[]

  private readonly connections: DuckLakeConnectionManager
  private readonly datasets: DuckLakeDatasetCatalog
  private readonly rows: DuckLakeRowReader
  private readonly changes: DuckLakeChangeReader
  private readonly compaction: DuckLakeCompaction
  private readonly snapshotReader: DuckLakeSnapshotReader
  private readonly writes: DuckLakeWriteCoordinator

  constructor(options: DuckLakeStorageOptions) {
    const normalizedOptions: DuckLakeStorageOptions = {
      ...options,
      alias: options.alias ?? "sixb_lake",
      createIfNotExists: options.createIfNotExists ?? true,
      readOnly: options.readOnly ?? false,
      duckdb: {
        ...options.duckdb,
        path: options.duckdb?.path ?? ":memory:",
      },
    }
    this.connections = new DuckLakeConnectionManager(normalizedOptions)
    this.datasets = new DuckLakeDatasetCatalog(normalizedOptions, this.connections)
    this.snapshotReader = new DuckLakeSnapshotReader(
      normalizedOptions,
      this.connections,
      this.datasets
    )

    this.endpoints = duckLakeEndpoints(options)

    const branchDataPath = branchDataPathOf(options)
    this.branches =
      branchDataPath === undefined && canBranch(options.catalog)
        ? new DuckLakeBranches(
            options,
            normalizedOptions,
            this.connections,
            (branch) => new DuckLakeStorage(branch)
          )
        : undefined

    this.maintenance = new DuckLakeMaintenance(
      normalizedOptions,
      this.connections,
      this.datasets,
      this.snapshotReader,
      branchDataPath === undefined ? { branches: this.branches } : { branchDataPath }
    )
    this.rows = new DuckLakeRowReader(normalizedOptions, this.connections, this.snapshotReader)
    this.changes = new DuckLakeChangeReader(
      normalizedOptions,
      this.connections,
      this.snapshotReader
    )
    this.writes = new DuckLakeWriteCoordinator(
      normalizedOptions,
      this.connections,
      this.datasets,
      this.snapshotReader,
      (dataset) => this.compaction.afterCommit(dataset)
    )
    this.compaction = new DuckLakeCompaction(normalizedOptions, this.connections, (run) =>
      this.writes.withCommitRuntime(run)
    )
    this.sql = new DuckLakeSqlExecutor(
      normalizedOptions,
      this.connections,
      this.datasets,
      this.snapshotReader,
      this.writes
    )
  }

  async createDataset(definition: DatasetDefinition): Promise<DatasetDefinition> {
    return this.datasets.createDataset(definition, (runtime, dataset) =>
      this.snapshotReader.getLatestVersionSummaryAtCurrentSnapshot(runtime, dataset)
    )
  }

  async assertDatasetDefinitionsCompatible(
    definitions: readonly DatasetDefinition[]
  ): Promise<void> {
    await this.datasets.assertDatasetDefinitionsCompatible(definitions)
  }

  async getDataset(datasetId: string): Promise<DatasetDefinition | null> {
    return this.datasets.getDataset(datasetId)
  }

  async listDatasets(): Promise<readonly DatasetDefinition[]> {
    return this.datasets.listDatasets()
  }

  async listDatasetCatalogState(
    datasetIds: readonly string[]
  ): Promise<readonly DatasetCatalogState[]> {
    return this.snapshotReader.listDatasetCatalogState(datasetIds)
  }

  async listVersions(datasetId: string, limit?: number): Promise<readonly DatasetVersion[]> {
    return this.snapshotReader.listVersions(datasetId, limit)
  }

  async beginWrite(input: BeginDatasetWriteInput): Promise<LakeWriteSession> {
    return this.writes.beginWrite(input)
  }

  async beginMerge(input: BeginDatasetMergeInput): Promise<LakeMergeSession> {
    return this.writes.beginMerge(input)
  }

  assertHoldsChanges(
    dataset: DatasetDefinition,
    changes: readonly MergeChange<DatasetRow, DatasetRow>[]
  ): void {
    assertDuckDbHoldsChanges(dataset, changes)
  }

  async getLatestVersion(datasetId: string): Promise<DatasetVersion | null> {
    return this.snapshotReader.getLatestVersion(datasetId)
  }

  async getVersion(datasetId: string, versionId: string): Promise<DatasetVersion | null> {
    return this.snapshotReader.getVersion(datasetId, versionId)
  }

  async listLatestVersionsSince(
    input: ListLatestVersionsSinceInput
  ): Promise<LatestVersionsSince | null> {
    return this.snapshotReader.listLatestVersionsSince(input)
  }

  readRows(input: ReadDatasetRowsInput): AsyncIterable<DatasetRow> {
    return this.rows.readRows(input)
  }

  readChanges(input: ReadDatasetChangesInput): Promise<DatasetChanges | null> {
    return this.changes.readChanges(input)
  }

  /**
   * `close()` is provider-specific and intentionally not part of the core
   * LakeStorage interface.
   */
  async close(): Promise<void> {
    await this.compaction.close()
    await this.connections.close()
  }
}

/**
 * Where a lake connects, for a branch's sandbox to be let through: a PostgreSQL catalog, the object
 * store each secret names an endpoint for, and AWS, for an `s3://` data path whose secret names
 * none. Another store reached at its provider's default endpoint, and a secret `setupSql` makes,
 * are left to what the deployment allows.
 */
function duckLakeEndpoints(options: DuckLakeStorageOptions): readonly BranchEndpoint[] {
  const endpoints: BranchEndpoint[] = []

  const { catalog } = options
  if (catalog.type === "postgres" && !catalog.host.startsWith("/")) {
    const host = catalog.host.includes(":") ? `[${catalog.host}]` : catalog.host
    endpoints.push({ name: "DuckLake catalog", url: `${host}:${catalog.port ?? 5432}` })
  }

  for (const secret of options.secrets ?? []) {
    if (secret.type === "azure" || !secret.endpoint) continue

    const scheme = secret.useSsl === false ? "http" : "https"
    const url = URL.parse(
      /^https?:\/\//.test(secret.endpoint) ? secret.endpoint : `${scheme}://${secret.endpoint}`
    )
    if (!url) continue

    // An object store over plain HTTP is reached over TCP, by its host and port.
    endpoints.push({
      name: "DuckLake files",
      url: url.protocol === "https:" ? url.origin : `${url.hostname}:${url.port || 80}`,
    })
  }

  const aws = awsDataPathEndpoint(options)
  if (aws) endpoints.push({ name: "DuckLake files", url: aws })

  return endpoints
}

/**
 * Where DuckDB reaches an `s3://` data path at AWS, when the S3 secret that applies to it (the one
 * whose scope matches it longest, as DuckDB picks) names no endpoint: the bucket's virtual-hosted
 * name in the secret's region, or the regional host with `urlStyle: "path"`. The region is the
 * secret's, or `us-east-1`, where DuckDB's `config` provider falls back. A `credential_chain`
 * secret without one takes its region from the chain when DuckDB creates it: unknown here, so
 * nothing is said.
 */
function awsDataPathEndpoint(options: DuckLakeStorageOptions): string | null {
  const dataPath = options.dataPath ?? ""
  const bucket = /^s3:\/\/([^/]+)/.exec(dataPath)?.[1]
  if (!bucket) return null

  const secret = (options.secrets ?? [])
    .filter((candidate) => candidate.type === "s3")
    .filter((candidate) => dataPath.startsWith(candidate.scope ?? ""))
    .sort((a, b) => (b.scope ?? "").length - (a.scope ?? "").length)[0]
  if (!secret || secret.endpoint) return null

  const region = secret.region ?? (secret.provider === "credential_chain" ? null : "us-east-1")
  if (!region) return null

  return secret.urlStyle === "path"
    ? `https://s3.${region}.amazonaws.com`
    : `https://${bucket}.s3.${region}.amazonaws.com`
}
