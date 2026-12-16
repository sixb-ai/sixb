import { MaterializationValidationError } from "../../materialization/errors"
import type {
  PinnedDatasetVersion,
  ProjectionExecution,
  ProjectionSourceBase,
  ProjectionSourceDeletion,
  ProjectionSourceEntry,
  ProjectionSourceRef,
} from "../../materialization/model"
import { utf8JsonByteLength } from "../../materialization/refs"
import type { StageSourceAssertion, StageSourceRoot } from "../../storage/ontology"
import type { MaterializerContext } from "../context"
import { throwIfAborted } from "../shared/abort"
import { chunkBySize } from "../shared/chunking"
import { normalizeProjectionEntity, normalizeProjectionSourceEntry } from "../shared/normalize"
import { type ProjectionEntryValidator, validateProjectionRootRef } from "./entry-validator"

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
    "projectId" | "storage" | "batching" | "projectionRegistry" | "clock"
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
  })

  let rootCount = 0
  let assertionCount = 0
  async function* assertions(): AsyncIterable<StageSourceAssertion | StageSourceRoot> {
    for await (const rawEntry of input.entries) {
      throwIfAborted(input.signal)
      if ("deleted" in rawEntry) {
        if (!input.base || rawEntry.deleted !== true) {
          throw new MaterializationValidationError(
            "Explicit root deletions require a pinned source base."
          )
        }
        const root = normalizeProjectionEntity(rawEntry.root)
        validateProjectionRootRef(
          context.projectionRegistry.resolveSource(input.source.projectionId),
          root
        )
        const stagingOrdinal = rootCount++
        if (stagingOrdinal >= input.resumeStagingOrdinal) yield { root, stagingOrdinal }
        continue
      }
      const entry = input.validateEntry(normalizeProjectionSourceEntry(rawEntry))
      const stagingOrdinal = rootCount++
      assertionCount += entry.assertions.length
      if (stagingOrdinal < input.resumeStagingOrdinal) continue
      for (const assertion of entry.assertions) {
        yield { root: entry.root, assertion, stagingOrdinal }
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
