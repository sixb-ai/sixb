import type { Database } from "bun:sqlite"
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
  materializationOutboxWrite,
  materializationPlanChunk,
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
  MaterializationPlanWorkRecord,
  MaterializationSession,
  MaterializationState,
  MaterializationStatePage,
  MaterializationVectorChangePage,
  OntologyCommitRecord,
  OntologyMaterializationStorage,
  ReadMaterializationStateInput,
  StageMaterializationWorkInput,
  StreamMaterializationStateInput,
  StreamMaterializationVectorChangesInput,
} from "@sixb/core/storage"
import { runDeferredReadTransaction, yieldSqliteEventLoop } from "../transactions"
import { listSqliteIncidentLinks } from "./incident-links"
import {
  type SqliteMaterializationSessionState,
  SqliteMaterializationSessions,
  type SqliteOntologyTransactionContext,
} from "./materialization-session"
import { SqliteMaterializationStateReader } from "./materialization-state"
import { SqliteMaterializationWriter } from "./materialization-writer"
import {
  canonicalJson,
  commitRecord,
  isSqliteConstraintError,
  originColumns,
  type SqliteOntologyCommitRow,
} from "./shared"
import { sqliteUniqueHolder } from "./unique-values"

/** Rows the provider reads and writes at once while it applies a staged plan. */
const APPLY_PAGE_ROWS = 1_000

export class SqliteOntologyMaterializationStorage implements OntologyMaterializationStorage {
  private readonly sessions: SqliteMaterializationSessions
  private readonly writer: SqliteMaterializationWriter

  constructor(
    private readonly db: Database,
    context: SqliteOntologyTransactionContext | null
  ) {
    this.sessions = new SqliteMaterializationSessions(db, context)
    this.writer = new SqliteMaterializationWriter(db)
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

  /** Write transactions run one at a time (`BEGIN IMMEDIATE`): holding one is the lock. */
  async lock(input: LockMaterializationInput): Promise<void> {
    this.sessions.assertTransaction()
    assertMaterializationHeader(input.header)
  }

  async begin(input: MaterializationPlanHeader): Promise<MaterializationSession> {
    assertMaterializationHeader(input)
    const session = this.sessions.create(input)
    try {
      this.assertCommitAbsent(input)
      const reader = new SqliteMaterializationStateReader(this.db, input.commit.projectId)
      for (const expected of input.expected.sources)
        this.assertSource(expected, input.commit.projectId)
      for (const expected of input.expected.objects) {
        assertExpectedObjectRevision(reader.effectiveObjectRevision(expected.ref), expected)
      }
      for (const expected of input.expected.links) {
        assertExpectedLinkRevision(reader.effectiveLinkLastCommit(expected.ref), expected)
      }
      const linkScopeRevisions = reader.linkScopeRevisions(input.expected.linkScopes)
      for (const [index, expected] of input.expected.linkScopes.entries()) {
        assertExpectedLinkScopeRevision(linkScopeRevisions[index]?.fingerprint, expected)
      }
      for (const expected of input.expected.points) {
        const point = reader.exactPoint(expected.series, expected.at)
        if ((point?.lastCommitId ?? null) !== expected.lastCommitId) {
          throw new MaterializationConflictError(
            "timeseries-point",
            `Telemetry point ${telemetryPointKey(expected.series, expected.at)} changed.`
          )
        }
      }
      return session.publicSession()
    } catch (error) {
      this.sessions.release(session)
      throw error
    }
  }

  async *streamState(
    input: StreamMaterializationStateInput
  ): AsyncIterable<MaterializationStatePage> {
    const session = this.sessions.require(input.session)
    assertPageRows(input.pageRows)
    const reader = new SqliteMaterializationStateReader(this.db, session.header.commit.projectId)
    for await (const request of input.requests) {
      this.sessions.require(input.session)
      const objects = uniqueSorted(request.objects, objectRefKey, objectRefSortKey)
      for (let offset = 0; offset < objects.length; offset += input.pageRows) {
        const page = reader.objectStates(objects.slice(offset, offset + input.pageRows))
        yield { objects: page, links: [], linkScopes: [], points: [] }
      }
      const links = uniqueSorted(
        [...request.links, ...(request.incidentLinks ?? [])],
        linkRefKey,
        linkRefSortKey
      )
      for (let offset = 0; offset < links.length; offset += input.pageRows) {
        const page = reader.linkStates(links.slice(offset, offset + input.pageRows))
        yield { objects: [], links: page, linkScopes: [], points: [] }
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
          linkScopes: reader.linkSlotStates(scopes.slice(offset, offset + input.pageRows)),
          points: [],
        }
      }
      const points = uniqueSorted(
        request.points,
        (point) => telemetryPointKey(point.series, point.at),
        (point) => telemetryPointSortKey(point.series, point.at)
      )
      for (let offset = 0; offset < points.length; offset += input.pageRows) {
        const page = reader.exactPoints(points.slice(offset, offset + input.pageRows))
        if (page.length > 0) yield { objects: [], links: [], linkScopes: [], points: page }
      }
      const uniqueValues = request.uniqueValues ?? []
      for (let offset = 0; offset < uniqueValues.length; offset += input.pageRows) {
        const uniqueHolders = uniqueValues
          .slice(offset, offset + input.pageRows)
          .flatMap((value) => {
            const primaryId = sqliteUniqueHolder(this.db, session.header.commit.projectId, value)
            return primaryId === null ? [] : [{ ...value, primaryId }]
          })
        if (uniqueHolders.length > 0) {
          yield { objects: [], links: [], linkScopes: [], points: [], uniqueHolders }
        }
      }
    }
  }

  async listIncidentLinks(input: ListIncidentLinksInput): Promise<IncidentLinkPage> {
    const session = this.sessions.require(input.session)
    return listSqliteIncidentLinks(this.db, session.header.commit.projectId, input)
  }

  async readState(input: ReadMaterializationStateInput): Promise<MaterializationState> {
    const request = prepareMaterializationStateRead(input)

    // One snapshot for every statement, so the read never straddles a commit.
    return runDeferredReadTransaction(this.db, () => {
      const reader = new SqliteMaterializationStateReader(this.db, request.projectId)
      return {
        objects: reader.objectStates(request.objects),
        links: reader.linkStates(request.links),
        linkScopes: reader.linkSlotStates(request.linkScopes),
      }
    })
  }

  async stageWork(input: StageMaterializationWorkInput): Promise<void> {
    this.sessions.stage(input)
    await yieldSqliteEventLoop()
  }

  async *streamVectorChanges(
    input: StreamMaterializationVectorChangesInput
  ): AsyncIterable<MaterializationVectorChangePage> {
    const session = this.sessions.require(input.session)
    assertPageRows(input.pageRows)
    beginMaterializationVectorChanges(session)
    for (const items of this.sessions.vectorChangePages(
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
    const firstOrdinal = session.appliedEventCount
    let ordinal = firstOrdinal
    this.db.run("SAVEPOINT sixb_ontology_apply")
    try {
      for (const records of this.sessions.lanePages(session, "apply", APPLY_PAGE_ROWS)) {
        // The writer orders tables its own way within a chunk; one phase per chunk keeps the
        // canonical phase order.
        for (const phase of splitByPhase(records)) {
          this.writer.apply(
            commit.projectId,
            commit.id,
            materializationPlanChunk(phase.map((record) => record.item))
          )
        }
        await yieldSqliteEventLoop()
      }
      for (const records of this.sessions.lanePages(session, "event", APPLY_PAGE_ROWS)) {
        const outbox = records.map((record) =>
          materializationOutboxWrite(commit, record.draft, ordinal++)
        )
        this.writer.apply(commit.projectId, commit.id, materializationPlanChunk([], outbox))
        await yieldSqliteEventLoop()
      }
      this.db.run("RELEASE SAVEPOINT sixb_ontology_apply")
    } catch (error) {
      this.db.run("ROLLBACK TO SAVEPOINT sixb_ontology_apply")
      this.db.run("RELEASE SAVEPOINT sixb_ontology_apply")
      throw error
    }
    if (input.continues) this.sessions.clearWork(session)
    return endMaterializationApply(session, input, ordinal - firstOrdinal)
  }

  async finalize(input: FinalizeMaterializationInput): Promise<ApplyMaterializationResult> {
    const session = this.sessions.require(input.session)
    this.assertCommitAbsent(session.header)
    await this.assertFinalization(session, input)
    const record = this.insertCommit(session.header, input)
    this.sessions.release(session)
    return { commit: record }
  }

  deactivateSessions(): void {
    this.sessions.deactivateAll()
  }

  private assertCommitAbsent(header: MaterializationPlanHeader): void {
    const origin = originColumns(header.commit.origin)
    const duplicate = this.db
      .query(
        `
          SELECT CASE
            WHEN id = ? THEN 'id'
            WHEN idempotency_key = ? THEN 'idempotency'
            ELSE 'origin'
          END AS duplicate
          FROM ontology_commits
          WHERE project_id = ? AND (
            id = ? OR idempotency_key = ? OR (
              ? IS NOT NULL AND origin_kind = ? AND origin_run_id = ?
              AND (origin_batch_ordinal IS ? OR origin_batch_ordinal = ?)
            )
          )
          LIMIT 1
        `
      )
      .get(
        header.commit.id,
        header.commit.idempotencyKey,
        header.commit.projectId,
        header.commit.id,
        header.commit.idempotencyKey,
        origin.runId,
        origin.kind,
        origin.runId,
        origin.batchOrdinal,
        origin.batchOrdinal
      ) as { readonly duplicate: "id" | "idempotency" | "origin" } | null
    if (!duplicate) return
    if (duplicate.duplicate === "origin") {
      throw new MaterializationConflictError(
        "run-correlation",
        "Ontology commit origin already has an authoritative commit."
      )
    }
    throw new MaterializationConflictError(
      "idempotency",
      duplicate.duplicate === "id"
        ? `Ontology commit '${header.commit.id}' already exists.`
        : "Ontology idempotency key already exists."
    )
  }

  private assertSource(
    expected: MaterializationPlanHeader["expected"]["sources"][number],
    projectId: string
  ): void {
    const source = this.db
      .query(`SELECT last_commit_id FROM ontology_sources WHERE project_id = ? AND source_id = ?`)
      .get(projectId, expected.source.projectionId) as { readonly last_commit_id: string } | null
    if ((source?.last_commit_id ?? null) !== expected.lastCommitId) {
      throw new MaterializationConflictError(
        "source-materialization",
        `Source '${expected.source.projectionId}' changed.`
      )
    }
  }

  private async assertFinalization(
    session: SqliteMaterializationSessionState,
    input: FinalizeMaterializationInput
  ): Promise<void> {
    const { commit } = session.header
    const { result } = input
    assertMaterializationFinalizationCorrelation(session, input)
    await yieldSqliteEventLoop()
    const eventCount = session.appliedEventCount
    const outbox = this.db
      .query(
        `
          SELECT COUNT(*) AS count, MIN(commit_ordinal) AS minimum, MAX(commit_ordinal) AS maximum
          FROM ontology_outbox WHERE project_id = ? AND commit_id = ?
        `
      )
      .get(commit.projectId, commit.id) as {
      readonly count: number
      readonly minimum: number | null
      readonly maximum: number | null
    }
    if (
      outbox.count !== eventCount ||
      (eventCount > 0 && (outbox.minimum !== 0 || outbox.maximum !== eventCount - 1))
    ) {
      invalidCorrelation("Outbox event ordinals must be contiguous from zero.")
    }
    await yieldSqliteEventLoop()

    if (commit.intent.kind === "telemetry") {
      const summary = this.sessions.telemetrySummary(session, commit.intent.pointCount)
      await yieldSqliteEventLoop()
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

  private insertCommit(
    header: MaterializationPlanHeader,
    input: FinalizeMaterializationInput
  ): OntologyCommitRecord {
    const { commit } = header
    const origin = originColumns(commit.origin)
    try {
      this.db
        .query(
          `
            INSERT INTO ontology_commits (
              project_id, id, idempotency_key, request_hash, execution_id,
              origin_kind, origin_run_id, origin_batch_ordinal, origin,
              ontology_revision, projection_revision, ownership_hash,
              intent, result, committed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, json(?), ?, ?, ?, json(?), json(?), ?)
          `
        )
        .run(
          commit.projectId,
          commit.id,
          commit.idempotencyKey,
          commit.requestHash,
          commit.executionId,
          origin.kind,
          origin.runId,
          origin.batchOrdinal,
          canonicalJson(commit.origin),
          commit.ontologyRevision,
          commit.projectionRevision ?? null,
          commit.ownershipHash ?? null,
          canonicalJson(commit.intent),
          canonicalJson(input.result),
          commit.committedAt
        )
    } catch (error) {
      if (isSqliteConstraintError(error)) {
        throw new MaterializationConflictError(
          "idempotency",
          "Ontology commit identity already exists."
        )
      }
      throw error
    }
    const row = this.db
      .query("SELECT * FROM ontology_commits WHERE project_id = ? AND id = ?")
      .get(commit.projectId, commit.id) as SqliteOntologyCommitRow
    return commitRecord(row)
  }
}

function splitByPhase(
  records: readonly MaterializationPlanWorkRecord[]
): MaterializationPlanWorkRecord[][] {
  const phases: MaterializationPlanWorkRecord[][] = []
  for (const record of records) {
    const current = phases[phases.length - 1]
    if (current && current[0]!.applyPhase === record.applyPhase) current.push(record)
    else phases.push([record])
  }
  return phases
}
