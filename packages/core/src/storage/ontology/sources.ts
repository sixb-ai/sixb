import type {
  OntologyLinkRef,
  OntologyLinkScopeRef,
  OntologyObjectRef,
  PinnedDatasetVersion,
  ProjectionEntityRef,
  ProjectionSourceAssertion,
  ProjectionSourceRef,
} from "../../materialization/model"

/**
 * What a projection's source is made from: one per projection, from its first commit on. The
 * objects and links it asserts are its roots (`StoredSourceRoot`).
 */
export interface OntologySourceRecord {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  /** The run that last finished it, or the one applying a source no run has finished. */
  readonly projectionRunId: string
  readonly projectionKind: "object" | "link"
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
  readonly createdAt: string
  /** The commit that last changed this record: the opening or the closing one of a run. */
  readonly lastCommitId: string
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
  /**
   * The versions whose runs changed part of the source since it was whole, this run's last: at most
   * the twenty latest.
   */
  readonly versions: readonly SourceVersion[]
  /** More versions than those did: the source may still hold values of each. */
  readonly earlierVersions?: boolean
}

/** A dataset version, as one revision of the projection reads it. */
export interface SourceVersion {
  readonly datasetVersion: PinnedDatasetVersion
  readonly projectionRevision: string
}

export interface StoredSourceObjectAssertion {
  readonly source: ProjectionSourceRef
  readonly root: ProjectionEntityRef
  readonly assertion: Extract<ProjectionSourceAssertion, { readonly kind: "object" }>
}

export interface StoredSourceLinkAssertion {
  readonly source: ProjectionSourceRef
  readonly root: ProjectionEntityRef
  readonly assertion: Extract<ProjectionSourceAssertion, { readonly kind: "link" }>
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
  readonly scopes: readonly OntologyLinkScopeRef[]
}

/** A link a live root asserts, and whose source the root is of. */
export interface SourceScopeLink {
  readonly source: ProjectionSourceRef
  readonly ref: OntologyLinkRef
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
  /** What the assertions hash to, in whatever order the projection made them. */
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
  readonly linksPending?: SourceLinksPendingWrite
  readonly commitId: string
  readonly committedAt: string
}

/**
 * An object has links pending while the commits of a run bring them, or take them away, a page at
 * a time. The source keeps its name, so that any later run reviews them: the object itself already
 * is what the source says. A commit that closes the source clears every one.
 */
export interface SourceLinksPendingWrite {
  /** One already pending is no conflict. */
  readonly added: readonly OntologyObjectRef[]
  /** One that is not pending is no conflict. */
  readonly settled: readonly OntologyObjectRef[]
}

export interface ListLinksPendingInput {
  readonly projectId: string
  readonly source: ProjectionSourceRef
  /** The object the page starts after. */
  readonly after?: OntologyObjectRef
  readonly limit: number
}

export interface LiveSourceRoot {
  readonly rootKey: string
  /** Null for a root written before roots kept their hash, or whose rows a migration rewrote. */
  readonly assertionsHash: string | null
}

/**
 * One dataset version whose values a source holds, under the projection revision that read it. A
 * null version stands for those the source no longer names: nothing says what they held.
 */
export type ActiveOntologySource = { readonly source: ProjectionSourceRef } & (
  | SourceVersion
  | { readonly datasetVersion: null }
)

export interface PurgeRetiredSourceRootsInput {
  readonly projectId: string
  /** The most rows one call deletes. */
  readonly limit: number
}

export interface OntologySourceStorage {
  getActive(input: GetActiveOntologySourceInput): Promise<OntologySourceRecord | null>
  /**
   * Every version the project's sources hold values of, in no particular order: one for a whole
   * source, and those a run left or leaves part of beside it, a null one for the earliest of many.
   */
  listActive(input: ListActiveOntologySourcesInput): Promise<readonly ActiveOntologySource[]>
  /** Every live root of the source with its hash, in pages, each root once. */
  readLiveRoots(input: ReadLiveSourceRootsInput): AsyncIterable<readonly LiveSourceRoot[]>
  /** The live roots among those named, in no order. */
  readRoots(input: ReadSourceRootsInput): Promise<readonly StoredSourceRoot[]>
  /** The links the project's sources assert in these link scopes, in no order. */
  listScopeLinks(input: ListSourceScopeLinksInput): Promise<readonly SourceScopeLink[]>
  /** The objects whose links a run of this source left to review, in a fixed order. */
  listLinksPending(input: ListLinksPendingInput): Promise<readonly OntologyObjectRef[]>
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
  /**
   * Deletes, a bounded number at a time, the rows an earlier release left behind that nothing
   * reads, and returns how many it deleted. Absent from a store that keeps none. It goes with the
   * rows: `source-cleanup.ts` in `@sixb/pg` says what else does.
   */
  purgeRetired?(input: PurgeRetiredSourceRootsInput): Promise<number>
}
