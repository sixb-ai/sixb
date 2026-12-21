import type { ProjectionCommitResult } from "../../materialization/model"
import { mayReadChanges } from "../../projections/revision"
import type {
  OntologyCommitWrite,
  OntologySourceRecord,
  SourceApplication,
  SourceChunkStep,
  SourceVersion,
} from "../../storage/ontology"
import type { MaterializerContext, MaterializerStorage } from "../context"
import { throwIfAborted } from "../shared/abort"
import {
  type CommitIdentity,
  createCommitIdentity,
  createProjectionChunkIdempotencyKey,
} from "../shared/identity"
import { applyChunk, type ChunkOutcome, OversizedChunkError } from "./apply-chunk"
import { ChunkQueue } from "./chunk-queue"
import { createdObjectsToWithdraw } from "./created-objects"
import type { PreparedProjectionReplacement } from "./replace"
import { SetAsideEntries } from "./set-aside"
import type { SourceEntry, SourceReading } from "./source-entries"

/**
 * One attempt to bring a source to a dataset version.
 *
 * 1. What the version asserts commits chunk by chunk as it is read.
 * 2. What the version no longer holds goes last, once the whole version is read.
 * 3. Entries blocked by a value another root of the run still holds are set aside, then applied in
 *    the order that frees each value before it is taken.
 * 4. The last commit closes the source: it now holds the version.
 */
export class ProjectionSourceRun {
  private readonly reading: SourceReading
  private readonly setAside: SetAsideEntries
  private readonly queue: ChunkQueue
  private readonly applying: SourceApplication
  private readonly assertsLinks: boolean
  private nextOrdinal: number
  /** Whether the source already says this run is applying it. */
  private opened: boolean
  /** Whether the chunks have an order: each takes what those before it gave up. */
  private ordered = false
  /** The commit that wrote the source's record last. */
  private sourceCommitId: string | null
  /** Roots the next chunk takes: fewer while commits take longer than they should. */
  private chunkRows: number

  constructor(
    private readonly context: MaterializerContext,
    private readonly command: PreparedProjectionReplacement,
    private readonly input: {
      readonly reading: SourceReading
      readonly active: OntologySourceRecord | null
      readonly nextOrdinal: number
      readonly fence: (storage: MaterializerStorage) => Promise<void>
    }
  ) {
    const { active } = input
    this.reading = input.reading
    this.nextOrdinal = input.nextOrdinal
    this.sourceCommitId = active?.lastCommitId ?? null
    this.opened = active?.applying?.projectionRunId === command.execution.projectionRunId
    this.applying = applicationOf(command, active)
    this.assertsLinks = command.projectionKind === "link"

    const { batching } = context
    this.chunkRows = batching.projectionChunkRows
    this.setAside = new SetAsideEntries({
      bytes: batching.projectionSpillBytes,
      circleRows: batching.projectionCircleRows,
      circleBytes: batching.projectionCircleBytes,
    })
    const inFlight = linksToOwnType(command) ? 1 : batching.projectionChunksInFlight
    this.queue = new ChunkQueue(
      {
        rows: () => this.chunkRows,
        bytes: batching.projectionChunkBytes,
        // The first commit marks the source before any other joins it.
        inFlight: () => (this.opened && !this.ordered ? inFlight : 1),
      },
      (entries) => this.applyEntries(entries)
    )
  }

  async apply(): Promise<ProjectionCommitResult> {
    try {
      await this.applyAsserted()
      await this.applyDeletions()
      return await this.close()
    } catch (error) {
      await this.queue.abandon()
      throw error
    } finally {
      this.reading.close()
      await this.setAside.close()
    }
  }

  /** Applies everything the version holds, so that only deletions are left. */
  private async applyAsserted(): Promise<void> {
    const { projectionSpillBytes } = this.context.batching
    let retryAt = projectionSpillBytes
    for await (const entry of this.reading.asserted()) {
      await this.queue.add(entry)
      if (this.setAside.bytes < retryAt) continue

      await this.applySetAside()
      retryAt = Math.max(projectionSpillBytes, this.setAside.bytes * 2)
    }

    const { withdrawCreatesBefore: editedBefore, resolved } = this.command
    if (editedBefore && resolved.definition._tag === "ObjectProjectionDefinition") {
      const { objectTypeId } = resolved.definition
      const created = { objectTypeId, editedBefore }
      for await (const entry of createdObjectsToWithdraw(this.context, created, this.reading)) {
        await this.queue.add(entry)
      }
    }

    await this.queue.settle()
    await this.settleSetAside()
  }

  private async applyDeletions(): Promise<void> {
    // A link moves in one commit, with the deletion of the one it replaces: the links that wait in
    // the queue look for theirs before any chunk takes it.
    if (this.assertsLinks && !this.queue.hasRoomFor(this.reading.deletionCount)) {
      await this.queue.drain()
    }
    for await (const entry of this.reading.deleted()) await this.queue.add(entry)
  }

  /** Ends the run with the entries kept back for its last commit. */
  private async close(): Promise<ProjectionCommitResult> {
    await this.queue.settle()
    // An object the dataset lost lives on when an edit created it, and can be blocked too.
    await this.settleSetAside()
    const last = this.queue.takeLast()

    const { result } = await this.commit(last, "closes")
    if (result) return result

    // They cannot end the run together: they apply like any others, and an empty commit closes.
    await this.applyEntries(last)
    await this.settleSetAside()
    const closed = await this.commit([], "closes")
    return closed.result!
  }

  /** Applies every entry set aside, or fails with what blocks one for good. */
  private async settleSetAside(): Promise<void> {
    while (this.setAside.count > 0) {
      const tried = await this.applySetAside()
      if (tried <= this.setAside.count) throw await this.setAside.conflict()
    }
  }

  /**
   * Applies the entries set aside whose turn came, one chunk after another: all of them once
   * everything is read. Returns how many it tried, since an edit may still block one.
   */
  private async applySetAside(): Promise<number> {
    await this.queue.drain()

    let tried = 0
    this.ordered = true
    const groups = this.setAside.takeGroups(
      (rootKey) => this.reading.takeDeletion(rootKey),
      (rootKey) => this.reading.isRead(rootKey)
    )
    for await (const group of groups) {
      tried += group.length
      await this.queue.add(...group)
    }
    await this.queue.drain()
    this.ordered = false
    return tried
  }

  /** One chunk before the last, which sets its blocked entries aside. */
  private async applyEntries(entries: readonly SourceEntry[]): Promise<void> {
    const { blocked } = await this.commit(entries, this.opened ? "continues" : "opens")
    await this.setAside.add(blocked)
  }

  private async commit(
    entries: readonly SourceEntry[],
    kind: SourceChunkStep["kind"]
  ): Promise<ChunkOutcome> {
    throwIfAborted(this.command.signal)
    try {
      return await this.commitChunk(entries, kind)
    } catch (error) {
      if (!(error instanceof OversizedChunkError)) throw error
      // The halves may leave entries blocked, so neither of them can close the run.
      if (kind === "closes") return { result: null, blocked: [] }

      const half = Math.ceil(entries.length / 2)
      await this.applyEntries(entries.slice(0, half))
      return this.commit(entries.slice(half), this.opened ? "continues" : "opens")
    }
  }

  private async commitChunk(
    entries: readonly SourceEntry[],
    kind: SourceChunkStep["kind"]
  ): Promise<ChunkOutcome> {
    const { command, context } = this
    const commit = this.createCommit(kind)
    const started = context.clock().getTime()
    const outcome = await applyChunk(
      context,
      {
        source: command.source,
        commit,
        ...(command.withdrawCreatesBefore
          ? { withdrawCreatesBefore: command.withdrawCreatesBefore }
          : {}),
        sourceWrite: {
          projectId: context.projectId,
          source: command.source,
          projectionRunId: command.execution.projectionRunId,
          projectionKind: command.projectionKind,
          datasetVersion: command.datasetVersion,
          projectionRevision: command.resolved.projectionRevision,
          ownershipHash: command.resolved.ownershipHash,
          ontologyRevision: command.resolved.ontologyRevision,
          assertionRevision: command.resolved.assertionRevision,
          step: kind === "opens" ? { kind, applying: this.applying } : { kind },
          commitId: commit.id,
          committedAt: commit.committedAt,
        },
        expectedSourceCommitId: this.sourceCommitId,
        fence: this.input.fence,
        displace: (rootKey) => this.reading.displace(rootKey),
        divisible: !this.ordered,
        ...(command.signal ? { signal: command.signal } : {}),
      },
      entries
    )
    this.sizeChunks(entries.length, context.clock().getTime() - started)

    if (outcome.result) {
      if (kind !== "continues") this.sourceCommitId = commit.id
      this.opened = true
      command.onCommit?.(outcome.result)
    }
    return outcome
  }

  /**
   * A chunk holds the objects it locks until it commits, and an edit of one waits that long. On a
   * busy database a full chunk can take tens of seconds: past `projectionChunkMillis`, the next
   * chunks take fewer roots, in proportion, down to a quarter. A chunk that filled up in time lets
   * them grow back.
   */
  private sizeChunks(rows: number, millis: number): void {
    const { projectionChunkRows, projectionChunkMillis } = this.context.batching
    if (rows === 0) return

    // Below this, what every commit costs whatever its size would slow the run more than it
    // shortens the wait.
    const fewest = Math.ceil(projectionChunkRows / 4)
    const fitting = Math.floor((rows * projectionChunkMillis) / Math.max(millis, 1))
    if (millis > projectionChunkMillis) {
      this.chunkRows = Math.max(fewest, Math.min(this.chunkRows, fitting))
    } else if (rows >= this.chunkRows) {
      this.chunkRows = Math.min(projectionChunkRows, this.chunkRows * 2, fitting)
    }
  }

  private createCommit(kind: SourceChunkStep["kind"]): OntologyCommitWrite {
    const { command, context } = this
    const { source, datasetVersion, runIdentity } = command
    const batchOrdinal = kind === "closes" ? undefined : this.nextOrdinal++
    const identity: CommitIdentity =
      batchOrdinal === undefined
        ? command.identity
        : createCommitIdentity({
            projectId: context.projectId,
            idempotencyKey: createProjectionChunkIdempotencyKey(
              command.execution.projectionRunId,
              batchOrdinal
            ),
            normalizedCallerIntent: { source, datasetVersion },
          })

    return {
      projectId: context.projectId,
      id: identity.commitId,
      idempotencyKey: identity.idempotencyKey,
      requestHash: identity.requestHash,
      executionId: command.scopeExecution.executionId,
      origin: {
        kind: "projection",
        projectionId: command.resolved.projectionId,
        projectionRunId: command.execution.projectionRunId,
        datasetId: datasetVersion.datasetId,
        datasetVersionId: datasetVersion.versionId,
        ...(batchOrdinal === undefined ? {} : { batchOrdinal }),
      },
      ontologyRevision: runIdentity.ontologyRevision,
      projectionRevision: runIdentity.projectionRevision,
      ownershipHash: runIdentity.ownershipHash,
      intent: { kind: "projection", source, datasetVersion },
      committedAt: context.clock().toISOString(),
    }
  }
}

/** What the source says of a run that applies it in several commits. */
function applicationOf(
  command: PreparedProjectionReplacement,
  active: OntologySourceRecord | null
): SourceApplication {
  const { datasetVersion, execution, resolved } = command
  const version: SourceVersion = {
    datasetVersion,
    projectionRevision: resolved.projectionRevision,
  }
  const earlier = (active?.applying?.versions ?? []).filter(
    (other) =>
      other.datasetVersion.versionId !== datasetVersion.versionId ||
      other.datasetVersion.datasetId !== datasetVersion.datasetId ||
      other.projectionRevision !== resolved.projectionRevision
  )

  return {
    projectionRunId: execution.projectionRunId,
    first: active === null || active.applying?.first === true,
    changesSuffice:
      active !== null &&
      mayReadChanges(active, {
        id: execution.projectionRunId,
        datasetId: datasetVersion.datasetId,
        resolved,
      }),
    versions: [...earlier, version],
  }
}

/**
 * Chunks that create objects of a type and link to objects of that same type wait on each other's
 * objects, so they commit one at a time.
 */
function linksToOwnType({ resolved: { definition } }: PreparedProjectionReplacement): boolean {
  if (definition._tag !== "ObjectProjectionDefinition") return false
  return Object.values(definition.links).some(
    ({ targetObjectTypeId }) => targetObjectTypeId === definition.objectTypeId
  )
}
