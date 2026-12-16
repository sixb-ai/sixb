import { compareStrings } from "../../json"
import { MaterializationValidationError } from "../../materialization/errors"
import { sha256Canonical } from "../../materialization/identity"
import type {
  PinnedDatasetVersion,
  ProjectionEntityRef,
  ProjectionExecution,
  ProjectionSourceAssertion,
  ProjectionSourceBase,
  ProjectionSourceDeletion,
  ProjectionSourceEntry,
  ProjectionSourceRef,
} from "../../materialization/model"
import { projectionEntityKey, utf8JsonByteLength } from "../../materialization/refs"
import type {
  ListLiveSourceRootsInput,
  LiveSourceRoot,
  StageSourceAssertion,
  StageSourceRoot,
} from "../../storage/ontology"
import { sourceEntityFromKey } from "../../storage/ontology/provider"
import type { MaterializerContext } from "../context"
import { throwIfAborted } from "../shared/abort"
import { chunkBySize } from "../shared/chunking"
import { normalizeProjectionEntity, normalizeProjectionSourceEntry } from "../shared/normalize"
import { type ProjectionEntryValidator, validateProjectionRootRef } from "./entry-validator"
import { LiveRoots } from "./live-roots"

export interface StagedProjectionMaterialization {
  readonly rootCount: number
  readonly assertionCount: number
}

/**
 * Persist and seal one explicit source-materialization candidate.
 *
 * A candidate is deliberately left staging/ready when execution is interrupted. The next delivery
 * of the same run adopts it and resumes at `resumeStagingOrdinal`: the entries are read again from
 * the start, since they are deterministic for the pinned version, but only the roots from that
 * ordinal on are written. Age is never used to infer abandonment; the run's end is.
 */
export async function stageProjectionMaterialization(
  context: Pick<
    MaterializerContext,
    "projectId" | "storage" | "batching" | "projectionRegistry" | "ontology" | "clock"
  >,
  input: {
    readonly source: ProjectionSourceRef
    readonly materializationId: string
    readonly execution: ProjectionExecution
    readonly projectionKind: "object" | "link"
    readonly datasetVersion: PinnedDatasetVersion
    readonly ontologyRevision: string
    readonly projectionRevision: string
    readonly ownershipHash: string
    readonly assertionRevision: string
    readonly createdAt: string
    readonly entries: AsyncIterable<ProjectionSourceEntry | ProjectionSourceDeletion>
    readonly base?: ProjectionSourceBase
    /** The entries are a read of the whole version, staged as a delta of `base`. */
    readonly wholeVersion?: boolean
    /** First root ordinal to write; earlier ones are already staged. */
    readonly resumeStagingOrdinal: number
    readonly validateEntry: ProjectionEntryValidator
    readonly signal?: AbortSignal
  }
): Promise<StagedProjectionMaterialization> {
  await context.storage.ontology.sources.beginMaterialization({
    projectId: context.projectId,
    source: input.source,
    materializationId: input.materializationId,
    execution: input.execution,
    projectionKind: input.projectionKind,
    protocol: "replacement",
    datasetVersion: input.datasetVersion,
    projectionRevision: input.projectionRevision,
    ownershipHash: input.ownershipHash,
    ontologyRevision: input.ontologyRevision,
    assertionRevision: input.assertionRevision,
    createdAt: input.createdAt,
    ...(input.base ? { base: input.base } : {}),
    ...(input.wholeVersion ? { wholeVersion: true } : {}),
  })

  const resolved = context.projectionRegistry.resolveSource(input.source.projectionId)
  // A whole-version read is a delta only under the same ownership, which names this type.
  const { definition } = resolved
  const roots =
    definition._tag === "ObjectProjectionDefinition"
      ? ({ kind: "object", objectTypeId: definition.objectTypeId } as const)
      : ({ kind: "link", objectTypeId: definition.sourceObjectTypeId } as const)
  const live = input.wholeVersion ? await readLiveRoots(context, input.source, roots) : undefined
  const changed = live ? changedRoots(context.ontology, live) : undefined
  let rootCount = 0
  let assertionCount = 0

  function* deletion(root: ProjectionEntityRef): Iterable<StageSourceRoot> {
    const stagingOrdinal = rootCount++
    if (stagingOrdinal >= input.resumeStagingOrdinal) yield { root, stagingOrdinal }
  }

  async function* assertions(): AsyncIterable<StageSourceAssertion | StageSourceRoot> {
    for await (const rawEntry of input.entries) {
      throwIfAborted(input.signal)
      if ("deleted" in rawEntry) {
        if (!input.base || rawEntry.deleted !== true) {
          throw new MaterializationValidationError(
            "Explicit root deletions require a pinned source base."
          )
        }
        if (live) {
          throw new MaterializationValidationError(
            "A read of the whole version deletes what it does not hold; it has no deletions."
          )
        }
        const root = normalizeProjectionEntity(rawEntry.root)
        validateProjectionRootRef(resolved, root)
        yield* deletion(root)
        continue
      }
      const entry = input.validateEntry(normalizeProjectionSourceEntry(rawEntry))
      const assertionsHash = hashSourceRootAssertions(entry.assertions)
      if (changed && !changed(entry, assertionsHash)) continue
      const stagingOrdinal = rootCount++
      assertionCount += entry.assertions.length
      if (stagingOrdinal < input.resumeStagingOrdinal) continue
      for (const assertion of entry.assertions) {
        yield { root: entry.root, assertion, stagingOrdinal, assertionsHash }
      }
    }
    // The live roots a read of the whole version did not see are no longer in the dataset. They
    // are the source's own, so they go even where the definition no longer owns them: a link
    // projection's ownership leaves out the target type, which a release may change.
    if (live) {
      for await (const page of liveRootPages(context, input.source, roots)) {
        throwIfAborted(input.signal)
        for (const { rootKey } of page) {
          if (!live.seen(rootKey)) yield* deletion(sourceEntityFromKey(rootKey))
        }
      }
    }
    throwIfAborted(input.signal)
  }

  for await (const rows of chunkBySize(assertions(), {
    maxRows: context.batching.sourceStageRows,
    maxBytes: context.batching.sourceStageBytes,
    byteLength: utf8JsonByteLength,
  })) {
    await context.storage.ontology.sources.stageRows({
      projectId: context.projectId,
      source: input.source,
      materializationId: input.materializationId,
      execution: input.execution,
      rows: rows.filter((row): row is StageSourceAssertion => "assertion" in row),
      deletions: rows.filter((row) => !("assertion" in row)),
    })
  }

  await context.storage.ontology.sources.markReady({
    projectId: context.projectId,
    source: input.source,
    materializationId: input.materializationId,
    execution: input.execution,
    rootCount,
    assertionCount,
    readyAt: context.clock().toISOString(),
  })
  return { rootCount, assertionCount }
}

/**
 * What every assertion of a root hashes to, in whatever order the projection made them. A
 * migration that rewrites a root's stored rows clears its hash: a later definition that maps a
 * removed property back would make assertions that hash as the old ones did, and the root, which
 * lost the property, would be left out.
 */
function hashSourceRootAssertions(assertions: readonly ProjectionSourceAssertion[]): string {
  return sha256Canonical(
    [...assertions]
      .map((assertion) => ({ key: projectionEntityKey(assertion), assertion }))
      .sort((left, right) => compareStrings(left.key, right.key))
      .map(({ assertion }) => assertion)
  )
}

/**
 * The source's live roots, a page at a time in root-key order. The deletions follow that order, so
 * a retry that reads the version again stages them at the same ordinals.
 */
async function* liveRootPages(
  context: Pick<MaterializerContext, "projectId" | "storage" | "batching">,
  source: ProjectionSourceRef,
  roots: ListLiveSourceRootsInput["roots"]
): AsyncIterable<readonly LiveSourceRoot[]> {
  const limit = context.batching.statePageRows
  let after: string | undefined
  while (true) {
    const page = await context.storage.ontology.sources.listLiveRoots({
      projectId: context.projectId,
      source,
      roots,
      ...(after === undefined ? {} : { after }),
      limit,
    })
    if (page.length > 0) yield page
    if (page.length < limit) return
    after = page[page.length - 1]!.rootKey
  }
}

async function readLiveRoots(
  context: Pick<MaterializerContext, "projectId" | "storage" | "batching">,
  source: ProjectionSourceRef,
  roots: ListLiveSourceRootsInput["roots"]
): Promise<LiveRoots> {
  const live = new LiveRoots()
  for await (const page of liveRootPages(context, source, roots)) {
    for (const root of page) live.add(root.rootKey, root.assertionsHash)
  }
  return live
}

/**
 * Whether a read of the whole version stages a validated entry. A root the read repeats fails the
 * run, as a repeated staged root does. One whose assertions hash as its live root's did is left
 * out, unless its object lacks a property every object must hold: staged, it is planned, and the
 * run fails on it as a full replacement does.
 */
function changedRoots(
  ontology: MaterializerContext["ontology"],
  live: LiveRoots
): (entry: ProjectionSourceEntry, assertionsHash: string) => boolean {
  const required = new Map<string, readonly string[]>()
  const requiredOf = (objectTypeId: string): readonly string[] => {
    let ids = required.get(objectTypeId)
    if (!ids) {
      const primaryId = ontology.getPrimaryPropertyId(objectTypeId)
      ids = ontology
        .resolveObjectType(objectTypeId)
        .properties.filter(
          (property) =>
            property.required && property.mode !== "telemetry" && property.id !== primaryId
        )
        .map((property) => property.id)
      required.set(objectTypeId, ids)
    }
    return ids
  }
  const lacksRequired = (entry: ProjectionSourceEntry) =>
    entry.assertions.some(
      (assertion) =>
        assertion.kind === "object" &&
        requiredOf(assertion.ref.objectTypeId).some(
          (propertyId) => !Object.hasOwn(assertion.properties, propertyId)
        )
    )

  return (entry, assertionsHash) => {
    const rootKey = projectionEntityKey(entry.root)
    const match = live.see(rootKey, assertionsHash)
    if (match === "repeated") {
      throw new MaterializationValidationError(`Source materialization repeats root ${rootKey}.`)
    }
    // A new root the read repeats is staged twice, and staging refuses it.
    return match !== "unchanged" || lacksRequired(entry)
  }
}
