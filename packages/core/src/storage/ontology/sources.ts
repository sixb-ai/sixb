import type {
  OntologyLinkRef,
  OntologyLinkScopeRef,
  OntologyObjectRef,
  PinnedDatasetVersion,
  ProjectionEntityRef,
  ProjectionExecution,
  ProjectionSourceAssertion,
  ProjectionSourceBase,
  ProjectionSourceRef,
} from "../../materialization/model"

export type OntologySourceMaterializationStatus =
  | "staging"
  | "ready"
  | "active"
  | "superseded"
  | "abandoned"

/**
 * One explicit, durable materialization of a projection source.
 *
 * Staging/ready records retain their execution token so every write can be fenced. Active and
 * terminal records clear it: queue execution ownership is transient and is not source authority.
 */
export interface OntologySourceRecord {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  readonly materializationId: string
  readonly projectionRunId: string
  readonly projectionKind: "object" | "link"
  readonly protocol: "replacement"
  readonly status: OntologySourceMaterializationStatus
  readonly executionToken: string | null
  readonly datasetVersion: PinnedDatasetVersion
  readonly projectionRevision: string
  readonly ownershipHash: string
  readonly ontologyRevision: string
  /**
   * What decided the source's assertions. A run whose definition has the same one applies as a
   * delta of this source, whatever else changed. Null for a source written before it was kept.
   */
  readonly assertionRevision: string | null
  /** The run applying a version in chunks, until it closes the source; null once whole. */
  readonly applying: SourceApplication | null
  readonly base?: ProjectionSourceBase
  /**
   * Staged from a read of the whole dataset version as a delta of `base`: the roots whose
   * assertions changed, and a deletion for each of the base's roots the read did not see. A retry
   * resumes a candidate only from a read of the same kind, whose roots come in the same order.
   */
  readonly wholeVersion: boolean
  /** Staged roots, including explicit deletions for a delta; null until sealed by markReady. */
  readonly rootCount: number | null
  /** Null until staging is sealed by markReady; zero explicitly represents an empty output. */
  readonly assertionCount: number | null
  readonly createdAt: string
  readonly readyAt: string | null
  readonly activatedAt: string | null
  readonly terminalAt: string | null
  readonly lastCommitId: string | null
  readonly updatedAt: string
}

/**
 * A run that changed part of a source and has not finished. The source's dataset version and
 * revisions still say what it last held whole, unless it never did.
 */
export interface SourceApplication {
  readonly projectionRunId: string
  /** No run has finished this source yet: its dataset version and revisions are this run's. */
  readonly first: boolean
  /**
   * The run started from a source that held its whole version, under a definition that asserts
   * what that version's did. Then every root the run may have changed is among the dataset's
   * changes since that version, and the same run may read only those again. Any other run reads
   * the whole version.
   */
  readonly changesSuffice: boolean
  /** The versions whose runs changed part of the source since it was whole, this run's included. */
  readonly versions: readonly SourceVersion[]
}

/** A dataset version, as one revision of the projection reads it. */
export interface SourceVersion {
  readonly datasetVersion: PinnedDatasetVersion
  readonly projectionRevision: string
}

export interface StoredSourceObjectAssertion {
  readonly source: ProjectionSourceRef
  readonly materializationId: string
  readonly root: ProjectionEntityRef
  readonly assertion: Extract<ProjectionSourceAssertion, { readonly kind: "object" }>
  readonly stagingOrdinal: number
}

export interface StoredSourceLinkAssertion {
  readonly source: ProjectionSourceRef
  readonly materializationId: string
  readonly root: ProjectionEntityRef
  readonly assertion: Extract<ProjectionSourceAssertion, { readonly kind: "link" }>
  readonly stagingOrdinal: number
}

export type StoredSourceAssertion = StoredSourceObjectAssertion | StoredSourceLinkAssertion

export interface GetActiveOntologySourceInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
}

export interface ListActiveOntologySourcesInput {
  readonly projectId: string
}

export interface ReadLiveSourceRootsInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  /** Roots a page holds at most. */
  readonly pageRows: number
}

export interface ReadSourceRootsInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  readonly roots: readonly ProjectionEntityRef[]
}

/** What a live root asserted, as the chunk that changes it needs it. */
export interface StoredSourceRoot extends LiveSourceRoot {
  /** The links it asserts: they change with it. */
  readonly links: readonly OntologyLinkRef[]
}

export interface ListSourceScopeLinksInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  readonly scopes: readonly OntologyLinkScopeRef[]
}

export interface ListCreatedObjectsInput {
  readonly projectId: string
  readonly objectTypeId: string
  /** Only objects whose edit is older: exclusive. */
  readonly editedBefore: string
  /** The primary id the page starts after. */
  readonly after?: string
  readonly limit: number
}

/** A root, with every assertion it makes from now on. */
export interface SourceRootWrite {
  readonly root: ProjectionEntityRef
  readonly assertions: readonly ProjectionSourceAssertion[]
  /** What the assertions hash to (`hashSourceRootAssertions`). */
  readonly assertionsHash: string
}

/**
 * Where a chunk stands in its run:
 * - `opens`: the first commit of a run that takes several. The source, created if need be, is
 *   `applying` the run's version.
 * - `continues`: the source's record stays as it is, so chunks commit side by side.
 * - `closes`: the source holds the run's version, and nothing is `applying`.
 */
export type SourceChunkStep =
  | { readonly kind: "opens"; readonly applying: SourceApplication }
  | { readonly kind: "continues" }
  | { readonly kind: "closes" }

export interface WriteSourceChunkInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  readonly projectionRunId: string
  readonly projectionKind: "object" | "link"
  readonly datasetVersion: PinnedDatasetVersion
  readonly projectionRevision: string
  readonly ownershipHash: string
  readonly ontologyRevision: string
  readonly assertionRevision: string
  readonly step: SourceChunkStep
  /** Each root is named once, across `writes` and `deletes`. */
  readonly writes: readonly SourceRootWrite[]
  /** One the source does not hold is no conflict. */
  readonly deletes: readonly ProjectionEntityRef[]
  readonly commitId: string
  readonly committedAt: string
}

/** A page of a source's live roots, after `after` in root-key order. */
export interface ListLiveSourceRootsInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  /**
   * What every root of the source is: an object of the type, or a link from it. Only keys in its
   * `projectionEntityKeyRange` are read, so the listing does not walk other types' roots.
   */
  readonly roots: { readonly kind: "object" | "link"; readonly objectTypeId: string }
  readonly after?: string
  readonly limit: number
}

export interface LiveSourceRoot {
  readonly rootKey: string
  /** Null for a root staged before roots kept their hash, or whose rows a migration rewrote. */
  readonly assertionsHash: string | null
}

/** One dataset version whose values a source holds, under the projection revision that read it. */
export interface ActiveOntologySource extends SourceVersion {
  readonly source: ProjectionSourceRef
}

export interface BeginSourceMaterializationInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  readonly materializationId: string
  readonly execution: ProjectionExecution
  readonly projectionKind: "object" | "link"
  readonly protocol: "replacement"
  readonly datasetVersion: PinnedDatasetVersion
  readonly projectionRevision: string
  readonly ownershipHash: string
  readonly ontologyRevision: string
  readonly assertionRevision: string
  readonly base?: ProjectionSourceBase
  /** See `OntologySourceRecord.wholeVersion`; only with a base. */
  readonly wholeVersion?: boolean
  readonly createdAt: string
}

/** One normalized assertion staged under an existing source materialization manifest. */
export interface StageSourceAssertion {
  readonly root: ProjectionEntityRef
  readonly assertion: ProjectionSourceAssertion
  readonly stagingOrdinal: number
  /**
   * What every assertion of the root hashes to (`hashSourceRootAssertions`), the same on each of
   * its rows. The root keeps it, so that a read of the whole version stages it again only once
   * it changes. Absent, the root counts as changed.
   */
  readonly assertionsHash?: string
}

export interface StageSourceRowsInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  readonly materializationId: string
  readonly execution: ProjectionExecution
  readonly rows: readonly StageSourceAssertion[]
  /** Explicit root removals, allowed only for a candidate with a pinned base. */
  readonly deletions?: readonly StageSourceRoot[]
}

export interface StageSourceRoot {
  readonly root: ProjectionEntityRef
  readonly stagingOrdinal: number
}

export interface StageSourceRowsResult {
  readonly inserted: number
  readonly unchanged: number
}

export interface MarkSourceMaterializationReadyInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  readonly materializationId: string
  readonly execution: ProjectionExecution
  readonly rootCount: number
  readonly assertionCount: number
  readonly readyAt: string
}

interface BaseAbandonSourceMaterializationInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  readonly execution: ProjectionExecution
  readonly abandonedAt: string
}

/** Abandon the current execution's exact candidate, e.g. an adopted one whose delta base moved. */
export interface AbandonSourceMaterializationCandidateInput
  extends BaseAbandonSourceMaterializationInput {
  readonly kind: "candidate"
  readonly materializationId: string
}

/**
 * Release whatever candidate a run still holds, whichever execution staged it. Called in the same
 * transaction as the run's terminal transition, so no candidate outlives its run.
 */
export interface AbandonRunSourceMaterializationInput
  extends BaseAbandonSourceMaterializationInput {
  readonly kind: "run"
}

export type AbandonSourceMaterializationInput =
  | AbandonSourceMaterializationCandidateInput
  | AbandonRunSourceMaterializationInput

export interface AdoptSourceMaterializationInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  readonly execution: ProjectionExecution
  readonly adoptedAt: string
}

export interface AdoptedSourceMaterialization {
  readonly record: OntologySourceRecord
  /**
   * Where staging resumes. Every root before this ordinal is complete; the root at it may be
   * partial and is staged again, which staging accepts for identical rows. Equals the root count
   * once the candidate is ready.
   */
  readonly resumeStagingOrdinal: number
}

export interface CleanupTerminalSourceMaterializationsInput {
  readonly projectId: string
  /** Exclusive cutoff for retired roots in superseded manifests, and for empty ones. */
  readonly terminalBefore: string
  /** Maximum total assertion, root-reference, and manifest deletions performed by one call. */
  readonly limit: number
}

export interface CleanupTerminalSourceMaterializationsResult {
  /** Assertion rows and root references deleted. */
  readonly rowsDeleted: number
  readonly materializationsDeleted: number
}

export interface PurgeAbandonedSourceMaterializationsInput {
  readonly projectId: string
  /** Maximum total assertion, root-reference, and manifest deletions performed by one call. */
  readonly limit: number
}

export interface AssertSourceMaterializationExecutionInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  readonly execution: ProjectionExecution
  /** Full immutable source identity, required when a candidate manifest is first created. */
  readonly identity?: Pick<
    BeginSourceMaterializationInput,
    | "projectionKind"
    | "protocol"
    | "datasetVersion"
    | "projectionRevision"
    | "ownershipHash"
    | "ontologyRevision"
  >
}

export type AssertSourceMaterializationExecution = (
  input: AssertSourceMaterializationExecutionInput
) => Promise<void> | void

export interface OntologySourceStorage {
  beginMaterialization(input: BeginSourceMaterializationInput): Promise<OntologySourceRecord>
  stageRows(input: StageSourceRowsInput): Promise<StageSourceRowsResult>
  markReady(input: MarkSourceMaterializationReadyInput): Promise<OntologySourceRecord>
  getActive(input: GetActiveOntologySourceInput): Promise<OntologySourceRecord | null>
  /**
   * Every version the project's sources hold values of, in no particular order: one for a whole
   * source, and those a run left or leaves part of beside it.
   */
  listActive(input: ListActiveOntologySourcesInput): Promise<readonly ActiveOntologySource[]>
  /**
   * The source's live roots and their assertions hashes, ordered by root key (by its UTF-8 bytes
   * where the provider sorts text), in pages. A read of the whole version compares against them.
   */
  listLiveRoots(input: ListLiveSourceRootsInput): Promise<readonly LiveSourceRoot[]>
  /** Every live root of the source with its hash, in pages, each root once. */
  readLiveRoots(input: ReadLiveSourceRootsInput): AsyncIterable<readonly LiveSourceRoot[]>
  /** The live roots among those named, in no order. */
  readRoots(input: ReadSourceRootsInput): Promise<readonly StoredSourceRoot[]>
  /** The links the source asserts in these link scopes, in no order. */
  listScopeLinks(input: ListSourceScopeLinksInput): Promise<readonly OntologyLinkRef[]>
  /**
   * Objects of a type that an edit created and no source asserts, by primary id. A projection that
   * removes what its dataset misses withdraws them.
   */
  listCreatedObjects(input: ListCreatedObjectsInput): Promise<readonly OntologyObjectRef[]>
  /**
   * Writes the roots of one chunk, within its commit. The run is fenced, and runs of one projection
   * follow each other, so nothing else writes the source meanwhile. A chunk that `continues`
   * finds the source applying its run, or throws a `source-materialization` conflict.
   */
  writeChunk(input: WriteSourceChunkInput): Promise<void>
  /** Hands a redelivered run's candidate to its current execution; null when it has none. */
  adopt(input: AdoptSourceMaterializationInput): Promise<AdoptedSourceMaterialization | null>
  abandon(input: AbandonSourceMaterializationCandidateInput): Promise<OntologySourceRecord>
  abandon(input: AbandonRunSourceMaterializationInput): Promise<OntologySourceRecord | null>
  /**
   * Roots retired before `terminalBefore`, with their rows, then the superseded manifests they
   * drained. Nothing reads a retired root, so maintenance passes the time its pass started.
   */
  cleanupTerminal(
    input: CleanupTerminalSourceMaterializationsInput
  ): Promise<CleanupTerminalSourceMaterializationsResult>
  /**
   * Abandoned candidates, whole and oldest first. Nothing reads an abandoned candidate, so it has
   * no retention; deleting one manifest at a time keeps each delete on the source-version index.
   */
  purgeAbandoned(
    input: PurgeAbandonedSourceMaterializationsInput
  ): Promise<CleanupTerminalSourceMaterializationsResult>
}
