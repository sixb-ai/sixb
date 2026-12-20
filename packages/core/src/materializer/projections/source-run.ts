import type { OntologyObjectRef, ProjectionCommitResult } from "../../materialization/model"
import { mayReadChanges } from "../../projections/revision"
import type {
  IncidentLinkPosition,
  OntologyCommitWrite,
  OntologySourceRecord,
  SourceApplication,
  SourceChunkStep,
  SourceVersion,
} from "../../storage/ontology"
import type { MaterializerContext, MaterializerTransaction } from "../context"
import { throwIfAborted } from "../shared/abort"
import {
  type CommitIdentity,
  createCommitIdentity,
  createProjectionChunkIdempotencyKey,
} from "../shared/identity"
import { applyChunk, type ChunkOutcome } from "./apply-chunk"
import { applyLinks, type LinksOutcome, type LinkWalk } from "./apply-links"
import { ChunkQueue } from "./chunk-queue"
import { createdObjectsToWithdraw } from "./created-objects"
import type { PreparedProjectionReplacement } from "./replace"
import { SetAsideEntries } from "./set-aside"
import type { SourceCommit } from "./source-commit"
import type { SourceEntry, SourceReading } from "./source-entries"

/**
 * The least part of a full commit one takes. Below it, what every commit costs whatever its size
 * would slow the run more than it shortens the wait.
 */
const FEWEST_SHARE = 1 / 4

/**
 * The most versions a source names while no run finishes it. The lake keeps each of them, and reads
 * take the markings of each, so a projection that fails version after version cannot name them all.
 */
const MOST_NAMED_VERSIONS = 20

/**
 * One attempt to bring a source to a dataset version.
 *
 * 1. What the version asserts commits chunk by chunk as it is read.
 * 2. What the version no longer holds goes last, once the whole version is read.
 * 3. Entries blocked by a value another root of the run still holds are set aside, then applied in
 *    the order that frees each value before it is taken.
 * 4. The links that do not fit in the commit of an object that appears or goes are shown right
 *    after it, or hidden before it, in commits of their own.
 * 5. The last commit closes the source: it now holds the version.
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
  /** The part of a full commit the next ones take: less while they last longer than they should. */
  private share = 1

  constructor(
    private readonly context: MaterializerContext,
    private readonly command: PreparedProjectionReplacement,
    private readonly input: {
      readonly reading: SourceReading
      readonly active: OntologySourceRecord | null
      readonly nextOrdinal: number
      readonly fence: (storage: MaterializerTransaction) => Promise<void>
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
    this.setAside = new SetAsideEntries({
      bytes: batching.projectionSpillBytes,
      circleRows: batching.projectionCircleRows,
      circleBytes: batching.projectionCircleBytes,
    })
    const inFlight = linksToOwnType(command) ? 1 : batching.projectionChunksInFlight
    this.queue = new ChunkQueue(
      {
        rows: () => Math.ceil(this.share * batching.projectionChunkRows),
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
    const [pending] = await this.listLinksPending({ limit: 1 })
    if (!pending) {
      const { result } = await this.commit(last, "closes")
      if (result) return result
    }

    // They cannot end the run, or not together: they apply like any others, and an empty commit
    // closes.
    await this.applyEntries(last)
    await this.settleSetAside()
    await this.showLinksPending()
    const closed = await this.commit([], "closes")
    return closed.result!
  }

  /**
   * Applies every entry set aside, or fails with what blocks one for good. A pass that frees nothing
   * is not enough to tell: meanwhile, an edit may have given what an entry waits for to an object
   * the version drops, which the next pass takes.
   */
  private async settleSetAside(): Promise<void> {
    let stalled = false
    while (this.setAside.count > 0) {
      const tried = await this.applySetAside()

      const stalls = tried <= this.setAside.count
      if (stalls && stalled) throw await this.setAside.conflict()
      stalled = stalls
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

  /**
   * One chunk before the last, with the links around its objects, which sets its blocked entries
   * aside. The links do not wait for the rest of the version: it may take long, or fail.
   */
  private async applyEntries(entries: readonly SourceEntry[]): Promise<void> {
    let outcome = await this.commit(entries, this.step)
    while (outcome.leaving.length > 0) {
      await this.commitLinks("hides", outcome.leaving)
      outcome = await this.commit(entries, this.step)
    }

    await this.setAside.add(outcome.blocked)
    await this.commitLinks("shows", outcome.pending)
  }

  /** Shows the links of the objects a run that stopped left pending, this one or another. */
  private async showLinksPending(): Promise<void> {
    const limit = this.context.batching.statePageRows
    let after: OntologyObjectRef | undefined

    while (true) {
      const objects = await this.listLinksPending({ limit, ...(after ? { after } : {}) })
      await this.commitLinks("shows", objects)
      if (objects.length < limit) return
      after = objects[objects.length - 1]
    }
  }

  private listLinksPending(page: { readonly after?: OntologyObjectRef; readonly limit: number }) {
    const { projectId, storage } = this.context
    return storage.ontology.sources.listLinksPending({
      projectId,
      source: this.command.source,
      ...page,
    })
  }

  /** Goes through the links around some objects, one commit after another. */
  private async commitLinks(
    kind: LinkWalk["kind"],
    objects: readonly OntologyObjectRef[]
  ): Promise<void> {
    let from: IncidentLinkPosition | null = { object: 0, after: null }
    while (from && from.object < objects.length) {
      const outcome: LinksOutcome = await this.commitTimed(this.step, 0, (commit) =>
        applyLinks(this.context, commit, { kind, objects, from: from! })
      )
      from = outcome.next
    }
  }

  private commit(
    entries: readonly SourceEntry[],
    kind: SourceChunkStep["kind"]
  ): Promise<ChunkOutcome> {
    const displace = (rootKey: string) => this.reading.displace(rootKey)
    return this.commitTimed(kind, entries.length, (commit) =>
      applyChunk(this.context, { ...commit, displace }, entries)
    )
  }

  /** What a commit that does not close the run does to the source's record. */
  private get step(): SourceChunkStep["kind"] {
    return this.opened ? "continues" : "opens"
  }

  private async commitTimed<TOutcome extends ChunkOutcome | LinksOutcome>(
    kind: SourceChunkStep["kind"],
    rows: number,
    apply: (commit: SourceCommit) => Promise<TOutcome>
  ): Promise<TOutcome> {
    const { command, context } = this
    throwIfAborted(command.signal)

    const commit = this.createSourceCommit(kind)
    const started = context.clock().getTime()
    const outcome = await apply(commit)
    this.sizeCommits({ rows, links: outcome.links }, context.clock().getTime() - started)

    if (outcome.result) {
      if (kind !== "continues") this.sourceCommitId = outcome.result.commitId
      this.opened = true
      command.onCommit?.(outcome.result)
    }
    return outcome
  }

  /**
   * A commit holds the objects it locks until it ends, and an edit of one waits that long. On a
   * busy database a full one can take tens of seconds: past `projectionChunkMillis`, the next ones
   * take fewer roots and links, in proportion, down to a quarter. One that was full and in time
   * lets them grow back.
   */
  private sizeCommits(
    took: { readonly rows: number; readonly links: number },
    millis: number
  ): void {
    const { projectionChunkRows, projectionChunkLinks, projectionChunkMillis } =
      this.context.batching
    const share = Math.max(took.rows / projectionChunkRows, took.links / projectionChunkLinks)
    if (share === 0) return

    const fitting = (share * projectionChunkMillis) / Math.max(millis, 1)
    if (millis > projectionChunkMillis) {
      this.share = Math.max(FEWEST_SHARE, Math.min(this.share, fitting))
    } else if (share >= this.share) {
      this.share = Math.min(1, this.share * 2, fitting)
    }
  }

  private createSourceCommit(kind: SourceChunkStep["kind"]): SourceCommit {
    const { command, context } = this
    const { resolved, withdrawCreatesBefore, signal } = command
    const commit = this.createCommit(kind)

    return {
      source: command.source,
      commit,
      ...(withdrawCreatesBefore ? { withdrawCreatesBefore } : {}),
      sourceWrite: {
        projectId: context.projectId,
        source: command.source,
        projectionRunId: command.execution.projectionRunId,
        projectionKind: command.projectionKind,
        datasetVersion: command.datasetVersion,
        projectionRevision: resolved.projectionRevision,
        ownershipHash: resolved.ownershipHash,
        ontologyRevision: resolved.ontologyRevision,
        assertionRevision: resolved.assertionRevision,
        step: kind === "opens" ? { kind, applying: this.applying } : { kind },
        commitId: commit.id,
        committedAt: commit.committedAt,
      },
      expectedSourceCommitId: this.sourceCommitId,
      mostLinks: Math.ceil(this.share * context.batching.projectionChunkLinks),
      fence: this.input.fence,
      ...(signal ? { signal } : {}),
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
  const versions = [...earlier, version]
  const leavesOut =
    versions.length > MOST_NAMED_VERSIONS || active?.applying?.earlierVersions === true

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
    versions: versions.slice(-MOST_NAMED_VERSIONS),
    ...(leavesOut ? { earlierVersions: true } : {}),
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
