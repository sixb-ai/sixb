import type { DatasetDefinition, DatasetRow, LakeStorageWithSql, MergeChange } from "@sixb/core"
import { readApplicationName } from "@sixb/core/internal/machine"
import type {
  BeginDatasetMergeInput,
  BeginDatasetWriteInput,
  DatasetCatalogState,
  DatasetChanges,
  DatasetVersion,
  IsDatasetAppendOnlyInput,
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
import type { DuckLakeCatalogOptions, DuckLakeStorageOptions } from "./types"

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

  get maxConcurrentOperations(): number {
    return this.connections.maxConcurrentOperations
  }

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
      catalog: withApplicationName(options.catalog),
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
      this.writes.withCommitRuntime(undefined, run)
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

  isAppendOnly(input: IsDatasetAppendOnlyInput): Promise<boolean> {
    return this.changes.isAppendOnly(input)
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
 * A PostgreSQL catalog's connections carry the process's role, as `sixb workers lake`, so
 * `pg_stat_activity` tells them from the storage's. The project's own name wins.
 */
function withApplicationName(catalog: DuckLakeCatalogOptions): DuckLakeCatalogOptions {
  if (catalog.type !== "postgres" || catalog.applicationName !== undefined) return catalog

  const parameters = Object.keys(catalog.parameters ?? {})
  if (parameters.some((name) => name.toLowerCase() === "application_name")) return catalog

  const name = readApplicationName()
  return name === undefined ? catalog : { ...catalog, applicationName: `${name} lake` }
}
