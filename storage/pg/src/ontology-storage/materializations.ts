import {
  linkRefKey,
  linkRefSortKey,
  linkScopeSortKey,
  MaterializationConflictError,
  MaterializationValidationError,
  objectRefKey,
  objectRefSortKey,
  telemetryPointKey,
  telemetryPointSortKey,
} from "@sixb/core/internal/materialization"
import {
  assertExpectedLinkRevision,
  assertExpectedLinkScopeRevision,
  assertExpectedObjectRevision,
  assertMaterializationFinalizationCorrelation,
  assertMaterializationHeader,
  assertPageRows,
  beginMaterializationApply,
  beginMaterializationVectorChanges,
  endMaterializationApply,
  invalidCorrelation,
  prepareMaterializationStateRead,
  sameNonnegativeCounts as sameCounts,
  uniqueSorted,
} from "@sixb/core/internal/ontology-storage-provider"
import type {
  AppliedMaterialization,
  ApplyMaterializationInput,
  ApplyMaterializationResult,
  FinalizeMaterializationInput,
  IncidentLinkPage,
  ListIncidentLinksInput,
  LockMaterializationInput,
  MaterializationPlanHeader,
  MaterializationSession,
  MaterializationState,
  MaterializationStatePage,
  MaterializationStateRequestChunk,
  MaterializationVectorChangePage,
  OntologyCommitRecord,
  OntologyCommitWrite,
  OntologyMaterializationStorage,
  ReadMaterializationStateInput,
  StageMaterializationWorkInput,
  StreamMaterializationStateInput,
  StreamMaterializationVectorChangesInput,
} from "@sixb/core/storage"
import type { SQLClient } from "../pg-client"
import { pipelined, runPgRepeatableReadTransaction } from "../transactions"
import { listPgIncidentLinks } from "./incident-links"
import { PgCommitLocks } from "./locks"
import {
  type PgMaterializationSessionState,
  PgMaterializationSessions,
  type PgOntologyTransactionContext,
} from "./materialization-session"
import { PgMaterializationStateReader } from "./materialization-state"
import { PgMaterializationWriter } from "./materialization-writer"
import { PgSessionWork } from "./session-work"
import { commitRecord, jsonParameter, originColumns, type PgOntologyCommitRow } from "./shared"
import { pgUniqueHolders } from "./unique-values"

export class PgOntologyMaterializationStorage implements OntologyMaterializationStorage {
  private readonly sessions: PgMaterializationSessions
  private readonly writer: PgMaterializationWriter
  private readonly locks: PgCommitLocks

  constructor(
    private readonly sql: SQLClient,
    private readonly context: PgOntologyTransactionContext | null
  ) {
    this.sessions = new PgMaterializationSessions(sql, context)
    this.writer = new PgMaterializationWriter(sql)
    this.locks = new PgCommitLocks(sql)
  }

  assertVectorSession(session: MaterializationSession, projectId: string, commitId?: string): void {
    const active = this.sessions.require(session)
    if (
      active.header.commit.projectId !== projectId ||
      (commitId !== undefined && active.header.commit.id !== commitId)
    ) {
      throw new MaterializationValidationError(
        "Vector mutation does not belong to this materialization session."
      )
    }
  }

  async lock(input: LockMaterializationInput): Promise<void> {
    this.sessions.assertTransaction()
    assertMaterializationHeader(input.header)
    if (!this.plansAreStale(input.header.commit)) return this.locks.lockCommit(input)

    await pipelined({
      plans: this.sql`SET LOCAL plan_cache_mode = force_custom_plan`,
      locks: this.locks.lockCommit(input),
    })
  }

  /**
   * Whether the plans PostgreSQL cached may predate the rows the tables hold now, and read all of
   * them for each key: while the storage refreshes statistics, and in the first commit of a
   * projection's run. Each statement is then planned for its own parameters.
   */
  private plansAreStale({ origin }: OntologyCommitWrite): boolean {
    if (this.context?.statisticsRefreshing) return true
    return origin.kind === "projection" && !origin.batchOrdinal
  }

  async begin(input: MaterializationPlanHeader): Promise<MaterializationSession> {
    assertMaterializationHeader(input)
    const session = this.sessions.create(input)
    try {
      await this.locks.lockHeader(input)
      await this.assertCommitAbsent(input)
      const reader = new PgMaterializationStateReader(this.sql, input.commit.projectId)
      await this.assertSources(input.expected.sources, input.commit.projectId)
      const objectRevisions = await reader.effectiveObjectRevisions(
        input.expected.objects.map((expected) => expected.ref)
      )
      for (const expected of input.expected.objects) {
        assertExpectedObjectRevision(
          objectRevisions.get(objectRefKey(expected.ref)) ?? null,
          expected
        )
      }
      const linkRevisions = await reader.effectiveLinkLastCommits(
        input.expected.links.map((expected) => expected.ref)
      )
      for (const expected of input.expected.links) {
        assertExpectedLinkRevision(linkRevisions.get(linkRefKey(expected.ref)), expected)
      }
      const linkScopeRevisions = await reader.linkScopeRevisions(input.expected.linkScopes)
      for (const [index, expected] of input.expected.linkScopes.entries()) {
        assertExpectedLinkScopeRevision(linkScopeRevisions[index]?.fingerprint, expected)
      }
      const points = await reader.exactPoints(input.expected.points)
      const pointRevisions = new Map(
        points.map(
          (point) => [telemetryPointKey(point.series, point.at), point.lastCommitId] as const
        )
      )
      for (const expected of input.expected.points) {
        if (
          (pointRevisions.get(telemetryPointKey(expected.series, expected.at)) ?? null) !==
          expected.lastCommitId
        ) {
          throw new MaterializationConflictError(
            "timeseries-point",
            `Telemetry point ${telemetryPointKey(expected.series, expected.at)} changed.`
          )
        }
      }
      return session.publicSession()
    } catch (error) {
      this.sessions.discard(session)
      throw error
    }
  }

  async *streamState(
    input: StreamMaterializationStateInput
  ): AsyncIterable<MaterializationStatePage> {
    const session = this.sessions.require(input.session)
    assertPageRows(input.pageRows)
    const reader = new PgMaterializationStateReader(this.sql, session.header.commit.projectId)
    for await (const request of input.requests) {
      this.sessions.require(input.session)
      await this.lockRequested(session.header.commit.projectId, request)

      const objects = uniqueSorted(request.objects, objectRefKey, objectRefSortKey)
      for (let offset = 0; offset < objects.length; offset += input.pageRows) {
        const refs = objects.slice(offset, offset + input.pageRows)
        let states = await reader.objectStates(refs)
        if (await this.locks.lockHidden(session.header.commit.projectId, states)) {
          states = await reader.objectStates(refs)
        }
        for (const state of states) this.locks.assertStillAbsent(state.effective)
        yield { objects: states, links: [], linkScopes: [], points: [] }
      }
      const links = uniqueSorted(
        [...request.links, ...(request.incidentLinks ?? [])],
        linkRefKey,
        linkRefSortKey
      )
      for (let offset = 0; offset < links.length; offset += input.pageRows) {
        const states = await reader.linkStates(links.slice(offset, offset + input.pageRows))
        yield { objects: [], links: states, linkScopes: [], points: [] }
      }
      const scopes = uniqueSorted(
        request.linkScopes,
        (scope) =>
          JSON.stringify([scope.source.objectTypeId, scope.source.primaryId, scope.linkId]),
        (scope) => linkScopeSortKey(scope.source, scope.linkId)
      )
      for (let offset = 0; offset < scopes.length; offset += input.pageRows) {
        yield {
          objects: [],
          links: [],
          linkScopes: await reader.linkSlotStates(scopes.slice(offset, offset + input.pageRows)),
          points: [],
        }
      }
      const points = uniqueSorted(
        request.points,
        (point) => telemetryPointKey(point.series, point.at),
        (point) => telemetryPointSortKey(point.series, point.at)
      )
      for (let offset = 0; offset < points.length; offset += input.pageRows) {
        const stored = await reader.exactPoints(points.slice(offset, offset + input.pageRows))
        if (stored.length > 0) {
          yield { objects: [], links: [], linkScopes: [], points: stored }
        }
      }
      const uniqueValues = request.uniqueValues ?? []
      for (let offset = 0; offset < uniqueValues.length; offset += input.pageRows) {
        const uniqueHolders = await pgUniqueHolders(
          this.sql,
          session.header.commit.projectId,
          uniqueValues.slice(offset, offset + input.pageRows)
        )
        if (uniqueHolders.length > 0) {
          yield { objects: [], links: [], linkScopes: [], points: [], uniqueHolders }
        }
      }
    }
  }

  async listIncidentLinks(input: ListIncidentLinksInput): Promise<IncidentLinkPage> {
    const session = this.sessions.require(input.session)
    return listPgIncidentLinks(this.sql, session.header.commit.projectId, input)
  }

  /** Holds what a request reads, as what an edit may do with it: a link belongs to its source. */
  private async lockRequested(
    projectId: string,
    request: MaterializationStateRequestChunk
  ): Promise<void> {
    const existenceOnly = new Set((request.existenceOnly ?? []).map(objectRefKey))
    await this.locks.lockObjects(projectId, {
      write: [
        ...request.objects.filter((ref) => !existenceOnly.has(objectRefKey(ref))),
        ...request.links.map((ref) => ref.source),
        ...request.linkScopes.map((scope) => scope.source),
        ...request.points.map((point) => point.series.object),
      ],
      exists: [...(request.existenceOnly ?? []), ...request.links.map((ref) => ref.target)],
    })
  }

  async readState(input: ReadMaterializationStateInput): Promise<MaterializationState> {
    const request = prepareMaterializationStateRead(input)

    const read = async (tx: SQLClient): Promise<MaterializationState> => {
      const reader = new PgMaterializationStateReader(tx, request.projectId)
      return {
        objects: await reader.objectStates(request.objects),
        links: await reader.linkStates(request.links),
        linkScopes: await reader.linkSlotStates(request.linkScopes),
      }
    }

    // One snapshot for every statement, so the read never straddles a commit. Short: it reads by id.
    return runPgRepeatableReadTransaction(this.sql, read, "short")
  }

  async stageWork(input: StageMaterializationWorkInput): Promise<void> {
    this.sessions.stage(input)
  }

  async *streamVectorChanges(
    input: StreamMaterializationVectorChangesInput
  ): AsyncIterable<MaterializationVectorChangePage> {
    const session = this.sessions.require(input.session)
    assertPageRows(input.pageRows)
    beginMaterializationVectorChanges(session)
    for await (const items of this.sessions.vectorChangePages(
      session,
      input.objectTypeIds,
      input.pageRows
    )) {
      yield { items }
    }
  }

  async apply(input: ApplyMaterializationInput): Promise<AppliedMaterialization> {
    const session = this.sessions.require(input.session)
    beginMaterializationApply(session, input)

    const { commit } = session.header
    const applied = await this.writer.applyStaged({
      work: session.work,
      firstOrdinal: session.appliedEventCount,
      projectId: commit.projectId,
      commitId: commit.id,
      committedAt: commit.committedAt,
    })
    const changes = this.context?.changes
    changes?.addObjects(session.work.objectWritesByType())
    changes?.add("links", applied.linkWrites)
    changes?.add("object_unique_values", applied.uniqueValueWrites)
    if (input.continues) session.work = new PgSessionWork()
    return endMaterializationApply(session, input, applied.eventCount)
  }

  async finalize(input: FinalizeMaterializationInput): Promise<ApplyMaterializationResult> {
    const session = this.sessions.require(input.session)
    await this.assertFinalization(session, input)
    const record = await this.insertCommit(session.header, input)
    this.sessions.discard(session)
    return { commit: record }
  }

  deactivateSessions(): void {
    this.sessions.deactivateAll()
  }

  /**
   * No commit holds this commit's id, idempotency key or origin, read in one statement. `begin`
   * checks it under the identity's locks, which it holds until commit: nothing can take them
   * meanwhile, and the insert's conflict reads them again only to name the one that clashed.
   */
  private async assertCommitAbsent(header: MaterializationPlanHeader): Promise<void> {
    const { commit } = header
    const origin = originColumns(commit.origin)
    const sameOrigin =
      origin.runId === null
        ? this.sql`FALSE`
        : this.sql`(origin_kind = ${origin.kind} AND origin_run_id = ${origin.runId}
            AND ${
              origin.batchOrdinal === null
                ? this.sql`origin_batch_ordinal IS NULL`
                : this.sql`origin_batch_ordinal = ${origin.batchOrdinal}`
            })`
    const duplicates = await this.sql<{ readonly id: string; readonly same_identity: boolean }[]>`
      SELECT id, (id = ${commit.id} OR idempotency_key = ${commit.idempotencyKey}) AS same_identity
      FROM ontology_commits
      WHERE project_id = ${commit.projectId}
        AND (id = ${commit.id} OR idempotency_key = ${commit.idempotencyKey} OR ${sameOrigin})
      FOR UPDATE
    `

    const identity =
      duplicates.find((row) => row.id === commit.id) ?? duplicates.find((row) => row.same_identity)
    if (identity) {
      throw new MaterializationConflictError(
        "idempotency",
        identity.id === commit.id
          ? `Ontology commit '${commit.id}' already exists.`
          : "Ontology idempotency key already exists."
      )
    }
    if (duplicates.length > 0) {
      throw new MaterializationConflictError(
        "run-correlation",
        "Ontology commit origin already has an authoritative commit."
      )
    }
  }

  private async assertSources(
    expectedSources: MaterializationPlanHeader["expected"]["sources"],
    projectId: string
  ): Promise<void> {
    if (expectedSources.length === 0) return
    const rows = await this.sql<{ readonly source_id: string; readonly last_commit_id: string }[]>`
      SELECT source_id, last_commit_id FROM ontology_sources
      WHERE project_id = ${projectId}
        AND source_id = ANY(
          ${expectedSources.map((expected) => expected.source.projectionId)}::text[]
        )
        AND status = 'active'
      FOR UPDATE
    `
    const lastCommits = new Map(rows.map((row) => [row.source_id, row.last_commit_id] as const))
    for (const { source, lastCommitId } of expectedSources) {
      if ((lastCommits.get(source.projectionId) ?? null) === lastCommitId) continue

      throw new MaterializationConflictError(
        "source-materialization",
        `Source '${source.projectionId}' changed.`
      )
    }
  }

  private async assertFinalization(
    session: PgMaterializationSessionState,
    input: FinalizeMaterializationInput
  ): Promise<void> {
    const { commit } = session.header
    const { result } = input
    assertMaterializationFinalizationCorrelation(session, input)
    const eventCount = session.appliedEventCount
    const [outbox] = await this.sql<
      {
        readonly count: number | string
        readonly minimum: number | string | null
        readonly maximum: number | string | null
      }[]
    >`
      SELECT COUNT(*) AS count, MIN(commit_ordinal) AS minimum,
        MAX(commit_ordinal) AS maximum
      FROM ontology_outbox
      WHERE project_id = ${commit.projectId} AND commit_id = ${commit.id}
    `
    const outboxCount = Number(outbox?.count ?? 0)
    const minimum = outbox?.minimum === null ? null : Number(outbox?.minimum)
    const maximum = outbox?.maximum === null ? null : Number(outbox?.maximum)
    if (
      outboxCount !== eventCount ||
      (eventCount > 0 && (minimum !== 0 || maximum !== eventCount - 1))
    ) {
      invalidCorrelation("Outbox event ordinals must be contiguous from zero.")
    }

    if (commit.intent.kind === "telemetry") {
      const summary = this.telemetrySummary(session, commit.intent.pointCount)
      if (summary.classifiedPoints !== commit.intent.pointCount) {
        invalidCorrelation(
          "Telemetry point classification coverage does not match the commit intent."
        )
      }
      if (result.kind !== "telemetry" || !sameCounts(result, summary.counts)) {
        invalidCorrelation("Telemetry result counts do not correlate with finalized work.")
      }
    }
  }

  private telemetrySummary(session: PgMaterializationSessionState, pointCount: number) {
    const { work } = session
    const points = work.items("point-upsert")
    const pointsCreated = points.filter(
      (point) => point.value.expected.lastCommitId === null
    ).length
    const pointsUpdated = points.length - pointsCreated
    return {
      classifiedPoints: work.classifiedPoints,
      counts: {
        pointsCreated,
        pointsUpdated,
        pointsUnchanged: pointCount - pointsCreated - pointsUpdated,
        latestObjectsChanged: work.items("object-upsert").length,
      },
    }
  }

  private async insertCommit(
    header: MaterializationPlanHeader,
    input: FinalizeMaterializationInput
  ): Promise<OntologyCommitRecord> {
    const { commit } = header
    const origin = originColumns(commit.origin)
    const rows = await this.sql<PgOntologyCommitRow[]>`
      INSERT INTO ontology_commits (
        project_id, id, idempotency_key, request_hash, execution_id,
        origin_kind, origin_run_id, origin_batch_ordinal, origin,
        ontology_revision, projection_revision, ownership_hash,
        intent, result, committed_at
      ) VALUES (
        ${commit.projectId}, ${commit.id}, ${commit.idempotencyKey}, ${commit.requestHash},
        ${commit.executionId},
        ${origin.kind}, ${origin.runId}, ${origin.batchOrdinal},
        ${jsonParameter(this.sql, commit.origin)}, ${commit.ontologyRevision},
        ${commit.projectionRevision ?? null}, ${commit.ownershipHash ?? null},
        ${jsonParameter(this.sql, commit.intent)},
        ${jsonParameter(this.sql, input.result)}, ${commit.committedAt}
      )
      ON CONFLICT DO NOTHING
      RETURNING *
    `
    if (!rows[0]) {
      await this.assertCommitAbsent(header)
      throw new MaterializationConflictError(
        "idempotency",
        "Ontology commit identity already exists."
      )
    }
    return commitRecord(rows[0])
  }
}
