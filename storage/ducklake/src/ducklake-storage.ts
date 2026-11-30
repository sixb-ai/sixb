import type { DatasetDefinition, DatasetRow, LakeStorageWithSql, MergeChange } from "@sixb/core"
import type {
  BeginDatasetMergeInput,
  BeginDatasetWriteInput,
  DatasetCatalogState,
  DatasetChanges,
  DatasetVersion,
  LakeFork,
  LakeForks,
  LakeMaintenance,
  LakeMergeSession,
  LakeWriteSession,
  LatestVersionsSince,
  ListLatestVersionsSinceInput,
  OpenLakeBranchInput,
  ReadDatasetChangesInput,
  ReadDatasetRowsInput,
} from "@sixb/core/lake-storage"
import { BranchLake, branchLakeOptions, normalizeBranchOptions } from "./internal/branch-lake"
import { DuckLakeChangeReader } from "./internal/ducklake-change-reader"
import { DuckLakeCompaction } from "./internal/ducklake-compaction"
import { DuckLakeConnectionManager } from "./internal/ducklake-connection-manager"
import { DuckLakeDatasetCatalog } from "./internal/ducklake-dataset-catalog"
import { DuckLakeForks } from "./internal/ducklake-forks"
import { DuckLakeMaintenance } from "./internal/ducklake-maintenance"
import { DuckLakeRowReader } from "./internal/ducklake-row-reader"
import { DuckLakeSnapshotReader } from "./internal/ducklake-snapshot-reader"
import { DuckLakeSqlExecutor } from "./internal/ducklake-sql-executor"
import { DuckLakeWriteCoordinator } from "./internal/ducklake-write-coordinator"
import { assertDuckDbHoldsChanges } from "./internal/value-limits"
import { isBranchVersionId } from "./internal/versions"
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
  readonly forks: LakeForks
  readonly fork: LakeFork | undefined

  private readonly connections: DuckLakeConnectionManager
  private readonly datasets: DuckLakeDatasetCatalog
  private readonly rows: DuckLakeRowReader
  private readonly changes: DuckLakeChangeReader
  private readonly compaction: DuckLakeCompaction
  private readonly snapshotReader: DuckLakeSnapshotReader
  private readonly writes: DuckLakeWriteCoordinator
  private readonly branch: BranchLake | undefined
  private readonly configured: DuckLakeStorageOptions

  constructor(options: DuckLakeStorageOptions) {
    this.configured = options
    const normalizedOptions: DuckLakeStorageOptions = {
      ...normalizeBranchOptions(options),
      alias: options.alias ?? "sixb_lake",
      createIfNotExists: options.createIfNotExists ?? true,
      readOnly: options.readOnly ?? false,
      duckdb: {
        ...options.duckdb,
        path: options.duckdb?.path ?? ":memory:",
      },
    }
    this.branch = options.branch ? new BranchLake(options.branch) : undefined
    this.connections = new DuckLakeConnectionManager(normalizedOptions, this.branch)
    this.datasets = new DuckLakeDatasetCatalog(normalizedOptions, this.connections)
    this.snapshotReader = new DuckLakeSnapshotReader(
      normalizedOptions,
      this.connections,
      this.datasets
    )
    const maintenance = new DuckLakeMaintenance(
      normalizedOptions,
      this.connections,
      this.datasets,
      this.snapshotReader
    )
    this.maintenance = maintenance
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
    this.forks = new DuckLakeForks(normalizedOptions, this.connections, this.snapshotReader)
    this.fork = this.branch ? { ownsVersion: isBranchVersionId } : undefined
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
   * This lake on a branch: the slice production cut is its catalog, imported the first time into
   * the branch's PostgreSQL schema; the project's DuckDB settings carry over, and production keeps
   * what the branch writes. See the README, "Branches".
   */
  openBranch(input: OpenLakeBranchInput): DuckLakeStorage {
    return new DuckLakeStorage(branchLakeOptions(this.configured, input))
  }

  /**
   * `close()` is provider-specific and intentionally not part of the core
   * LakeStorage interface.
   */
  async close(): Promise<void> {
    try {
      await this.compaction.close()
      await this.connections.close()
    } finally {
      await this.branch?.close()
    }
  }
}
