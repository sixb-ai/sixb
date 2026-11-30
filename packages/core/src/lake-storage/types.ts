import type { DatasetDefinition, DatasetSchema } from "../datasets"
import type { MergeChange } from "../datasets/changes"
import type { LakeFork, LakeForks } from "./forks"
import type { LakeMaintenance } from "./maintenance"
import type { BeginDatasetMergeInput, LakeMergeSession } from "./merge"

export type DatasetWriteMode = "snapshot" | "append"
export type DatasetVersionMode = DatasetWriteMode | "merge" | "schema"

export type DatasetRow = Readonly<Record<string, unknown>>

export type LakeStandardId = "ducklake"

export interface LakeStandardDescriptor<TStandard extends LakeStandardId = LakeStandardId> {
  readonly id: TStandard
  readonly version?: string
}

export interface DatasetVersionRef {
  readonly datasetId: string
  readonly versionId: string
}

export interface DatasetProducer {
  readonly kind: "sync" | "pipeline" | "ingest"
  /** For ingestion, the bound execution id; otherwise the sync/pipeline definition id. */
  readonly id?: string
  readonly runId?: string
  readonly stepId?: string
}

/** A column of a dataset, by dataset id and column name. */
export interface DatasetColumnRef {
  readonly datasetId: string
  readonly column: string
}

/**
 * Which dataset columns the values of a version, or of one transform, come from.
 *
 * A column depends on the columns `rows` lists and on the ones `columns` lists for it. A column
 * missing from `columns` could depend on anything.
 */
export interface DatasetColumnLineage {
  /** Columns that decide which rows exist or their order. Every column depends on them. */
  readonly rows: readonly DatasetColumnRef[]
  /** Columns whose values flow into each column. Lists every column. */
  readonly columns: Readonly<Record<string, readonly DatasetColumnRef[]>>
}

/**
 * A version whose rows come, at least in part, from a version whose lineage is unknown, such as
 * a pipeline version written before Sixb recorded lineage. Every column could hold anything.
 */
export interface DatasetUnknownLineage {
  /** Names the version or write the lineage was lost at, for diagnostics. */
  readonly unknown: string
}

/** What a dataset version records about where everything it holds comes from. */
export type DatasetVersionLineage = DatasetColumnLineage | DatasetUnknownLineage

export interface DatasetVersion {
  readonly datasetId: string
  readonly versionId: string
  readonly parentVersionId?: string
  readonly mode: DatasetVersionMode
  readonly createdAt: Date
  readonly schema: DatasetSchema
  readonly producer?: DatasetProducer
  readonly inputs?: readonly DatasetVersionRef[]
  /**
   * Every dataset column the values of this version come from, across every upstream step, and
   * including the rows it keeps from its parent. Markings are read from it, so classifying a
   * version reads no other version.
   *
   * Providers store the value `lineageAtCommit` returns, and return it as stored: Sixb validates
   * it when it reads it. Absent on a version written before its provider recorded it
   * (`LakeStorage.recordsLineage`), and on a pipeline version whose writer passed none.
   */
  readonly lineage?: DatasetVersionLineage
  /**
   * Whether this version's rows differ from those of the version it was committed on top of. False
   * for a version that only records new provenance, such as identical rows computed from new input
   * versions, or that only advances source ordering. A dataset's first version and a schema change
   * count as changed, and so does a stored version that predates this field.
   */
  readonly rowsChanged: boolean
  /**
   * Whether this version's lineage classifies its rows otherwise than the lineage of the version it
   * was committed on top of (`hasDatasetLineageChanges`), so its markings may differ. A dataset's
   * first version and a schema change count as changed, and so does a stored version that predates
   * this field.
   */
  readonly lineageChanged: boolean
  readonly rowCount?: number
  readonly sizeBytes?: number
}

export interface DatasetLatestVersionSummary {
  readonly datasetId: string
  readonly versionId: string
  readonly mode: DatasetVersionMode
  readonly createdAt: Date
  readonly rowCount?: number
}

export interface DatasetCatalogState {
  readonly datasetId: string
  readonly materialized: boolean
  readonly latestVersion?: DatasetLatestVersionSummary | null
}

export interface ListLatestVersionsSinceInput {
  /** A cursor returned by an earlier call, or null to start at the lake's current position. */
  readonly cursor: string | null
  /** Report only these datasets. Omit to report every dataset. */
  readonly datasetIds?: readonly string[]
}

export interface LatestVersionsSince {
  /** Opaque position to pass to the next call. */
  readonly cursor: string
  /**
   * The newest data-bearing (non-`schema`) version of each dataset that committed one after the
   * input cursor and up to the returned one, in no particular order. A provider may stop short of
   * its newest commit to bound one call; the next call continues. Empty for a null input cursor.
   */
  readonly versions: readonly DatasetLatestVersionSummary[]
}

export interface BeginDatasetWriteInput {
  readonly dataset: DatasetDefinition
  readonly mode?: DatasetWriteMode
  readonly producer?: DatasetProducer
  readonly inputs?: readonly DatasetVersionRef[]
  /**
   * The resolved lineage of the rows this write adds: for a pipeline step, its own lineage mapped
   * through its input versions with `resolveStepLineage`. The provider merges in what the version
   * keeps of its parent at commit (`lineageAtCommit`). A pipeline write without it is classified
   * with every marking; any other write without it depends on its own columns only.
   */
  readonly lineage?: DatasetVersionLineage
}

export interface ReadDatasetRowsInput {
  readonly datasetId: string
  /**
   * Pins an immutable physical row sequence. For an explicit version, providers must return the
   * same order across reads and reopen; `offset: N` is exactly the suffix starting at row N.
   */
  readonly versionId?: string
  /** Column projection must not alter the physical row order. */
  readonly columns?: readonly string[]
  readonly limit?: number
  readonly offset?: number
  /** Cancel an active read or a read waiting for provider capacity. */
  readonly signal?: AbortSignal
}

export interface ReadDatasetChangesInput {
  readonly datasetId: string
  readonly fromVersionId: string
  readonly toVersionId: string
  /** Stable, unique row identity in both versions; it need not be the dataset primary key. */
  readonly keyColumns: readonly string[]
  /** Complete inputs of the consumer's calculation, including key columns and timestamps. */
  readonly columns: readonly string[]
  readonly signal?: AbortSignal
}

export interface DatasetRowChange {
  /** Null for an insertion. Otherwise includes every requested column. */
  readonly before: DatasetRow | null
  /** Null for a deletion. Otherwise includes every requested column. */
  readonly after: DatasetRow | null
}

/** A complete, pinned change set. Call close in finally, including when iteration never starts. */
export interface DatasetChanges {
  readonly fromRowCount: number
  readonly toRowCount: number
  /** Exact number of records the iterator must deliver before EOF. */
  readonly changeCount: number
  /**
   * At most one record per key, with at least one non-null image. Includes every changed key;
   * providers may conservatively include equal images (for example, reordered JSON fields).
   * Order is unspecified. Consumers must exhaust the stream before publishing its result.
   */
  readonly changes: AsyncIterable<DatasetRowChange>
  close(): Promise<void>
}

export interface CommitDatasetWriteInput {
  /** Atomic version guard; null requires that no version exists, undefined leaves it unguarded. */
  readonly expectedLatestVersionId?: string | null
  readonly commitMessage?: string
}

export interface DatasetWriteCommitResult extends DatasetVersion {
  /**
   * Whether this operation created the returned version or reused the
   * unchanged latest version. When a latest version exists, providers must
   * report `unchanged` and reuse it for commits that change neither visible
   * dataset content nor provenance (`hasDatasetProvenanceChanges`): a snapshot whose
   * rows equal the latest visible rows
   * (order-insensitive, with equal duplicate counts), or an append of zero
   * rows. Without a latest version, an empty snapshot or append still creates
   * the first addressable dataset version. New input versions create a version
   * even for identical rows, so a newer pipeline calculation fences concurrent
   * work based on older inputs.
   */
  readonly outcome: "created" | "unchanged"
}

export interface LakeWriteSession {
  writeRows(rows: Iterable<DatasetRow> | AsyncIterable<DatasetRow>): Promise<void>
  commit(input?: CommitDatasetWriteInput): Promise<DatasetWriteCommitResult>
  abort(): Promise<void>
}

export interface LakeStorage {
  readonly standard?: LakeStandardDescriptor
  /**
   * Whether this provider stores `DatasetVersion.lineage` on every version it commits, as
   * `lineageAtCommit` returns it.
   *
   * A version without lineage from such a provider was committed before it recorded lineage: a
   * pipeline version could hold anything, any other version what its own columns declare. Without
   * this declaration, every version without lineage could hold anything, so a provider that drops
   * the lineage it is given cannot declassify the rows a merge keeps of a pipeline version.
   */
  readonly recordsLineage?: boolean

  /**
   * Read-only preflight for hosts that want to fail before serving traffic.
   *
   * Implementations must not create datasets, apply DDL, write rows, or commit
   * versions from this method. Missing persisted datasets should be treated as
   * compatible because createDataset remains the materialization path.
   */
  assertDatasetDefinitionsCompatible(definitions: readonly DatasetDefinition[]): Promise<void>

  createDataset(definition: DatasetDefinition): Promise<DatasetDefinition>
  getDataset(datasetId: string): Promise<DatasetDefinition | null>
  listDatasets(): Promise<readonly DatasetDefinition[]>

  /**
   * Bulk catalog-summary read for the dataset list view.
   *
   * Returns lightweight materialized + latest-version state for the requested
   * dataset ids using a bounded number of catalog calls, never a per-dataset
   * full version hydration or a count(*) over dataset contents. Row counts are
   * only populated when storage already knows them cheaply (such as Sixb commit
   * metadata); otherwise `rowCount` is omitted.
   */
  listDatasetCatalogState(datasetIds: readonly string[]): Promise<readonly DatasetCatalogState[]>

  listVersions(datasetId: string, limit?: number): Promise<readonly DatasetVersion[]>

  beginWrite(input: BeginDatasetWriteInput): Promise<LakeWriteSession>
  beginMerge(input: BeginDatasetMergeInput): Promise<LakeMergeSession>
  /**
   * Throws a `LakeValueRefusedError` for the first change this lake cannot hold, as far as it can
   * tell without writing, so that `ingest` refuses it to its caller rather than after answering.
   * Optional, and allowed to miss some: what it misses is refused when the change is written.
   */
  assertHoldsChanges?(
    dataset: DatasetDefinition,
    changes: readonly MergeChange<DatasetRow, DatasetRow>[]
  ): void

  getLatestVersion(datasetId: string): Promise<DatasetVersion | null>
  getVersion(datasetId: string, versionId: string): Promise<DatasetVersion | null>

  /**
   * Change feed: which datasets committed data since a cursor. Consumers that must not miss a
   * commit, such as projection reconciliation, poll it instead of reading every dataset's latest
   * version. Its cost must not grow with the lake's history: an idle read should be about as
   * cheap as one metadata lookup.
   *
   * Null means the cursor is no longer a position in this lake (for example, the catalog was
   * recreated or the cursor's commit expired): read current state, then restart from null.
   */
  listLatestVersionsSince(input: ListLatestVersionsSinceInput): Promise<LatestVersionsSince | null>

  /** Explicit immutable-version reads have stable physical order and stable offset semantics. */
  readRows(input: ReadDatasetRowsInput): AsyncIterable<DatasetRow>

  /**
   * Optional comparison of two immutable versions. Null means the snapshots, schemas or unique
   * keys cannot support a complete delta: use a full read. Operational errors must propagate.
   * Iteration releases the provider connection between bounded pages, allowing other lake work.
   *
   * Between versions of identical rows, such as a version and one that only records new input
   * versions after it, a provider may return the empty delta without checking the keys: no row
   * needs an identity to be paired.
   */
  readChanges?(input: ReadDatasetChangesInput): Promise<DatasetChanges | null>

  /** Optional retention and storage description. A provider that keeps no history omits it. */
  readonly maintenance?: LakeMaintenance

  /** Optional: what a branch needs to read this lake in place. */
  readonly forks?: LakeForks

  /** Set when this lake is a branch's: which versions the branch wrote. */
  readonly fork?: LakeFork

  /**
   * This lake on a branch, with the project's settings: the slice production cut for it is its
   * catalog, kept in the branch's own database, and production keeps the files it writes.
   * Optional: a lake without it gives a branch no production dataset.
   */
  openBranch?(input: OpenLakeBranchInput): LakeStorage

  /** Release external resources. Optional: a provider that owns none omits it. */
  close?(): void | Promise<void>
}

export interface OpenLakeBranchInput {
  /**
   * The branch's own PostgreSQL database, as a `postgres://` URL, and the schema its lake catalog
   * is kept in. The first open on a schema without a catalog imports the slice into it, whole or
   * not at all; every later open, from any machine, attaches what is there.
   */
  readonly database: { readonly url: string; readonly schema: string }
  /** The slice production cut for the branch, as a local file. Called only to import it. */
  readonly slice: () => string | Promise<string>
  /** Production's routes for the slice's files and the branch's own, and the slice token. */
  readonly production: {
    /** Production's API origin followed by `/api/lake/slice-files/`. */
    readonly sliceFilesUrl: string
    /** Production's API origin followed by `/api/lake/branch-files/`. */
    readonly branchFilesUrl: string
    /** Called again when production answers that the last one expired. */
    readonly token: () => string | Promise<string>
  }
  /** This machine's directory for the lake: production's files are cached there by name. */
  readonly cacheDirectory: string
}
