import {
  assertPinnedDatasetWatermark,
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
  assertSourceActivationCorrelation,
  beginMaterializationApply,
  beginMaterializationVectorChanges,
  cardinalityViolation,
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
  MaterializationCardinalityOccupantWorkRecord,
  MaterializationPlanHeader,
  MaterializationSession,
  MaterializationState,
  MaterializationStatePage,
  MaterializationVectorChangePage,
  OntologyCommitRecord,
  OntologyMaterializationStorage,
  ReadMaterializationStateInput,
  SourceActivationWrite,
  StageMaterializationWorkInput,
  StreamMaterializationStateInput,
  StreamMaterializationVectorChangesInput,
} from "@sixb/core/storage"
import { objectPartitionName } from "../objects/partitions"
import type { SQLClient } from "../pg-client"
import { isUniqueViolation } from "../storage-errors"
import { lockAdvisoryKeys, runPgRepeatableReadTransaction } from "../transactions"
import {
  type PgMaterializationSessionState,
  PgMaterializationSessions,
  type PgOntologyTransactionContext,
} from "./materialization-session"
import { linkSortExpression, PgMaterializationStateReader } from "./materialization-state"
import { PgMaterializationWriter } from "./materialization-writer"
import { boundReplacementPlan, PG_PLAN_WORK_TABLE } from "./replacement-plans"
import {
  assertProjectionExecution,
  commitRecord,
  jsonParameter,
  ontologyLockKey,
  originColumns,
  type PgOntologyCommitRow,
  type PgOntologySourceRow,
  toIsoString,
} from "./shared"
import { activateSourceRoots } from "./source-roots"
import { pgUniqueHolders } from "./unique-values"

export class PgOntologyMaterializationStorage implements OntologyMaterializationStorage {
  private readonly sessions: PgMaterializationSessions
  private readonly writer: PgMaterializationWriter

  constructor(
    private readonly sql: SQLClient,
    context: PgOntologyTransactionContext | null
  ) {
    this.sessions = new PgMaterializationSessions(sql, context)
    this.writer = new PgMaterializationWriter(sql)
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

  async begin(input: MaterializationPlanHeader): Promise<MaterializationSession> {
    assertMaterializationHeader(input)
    const session = this.sessions.create(
      input,
      input.plan ? await boundReplacementPlan(this.sql, input) : null
    )
    try {
      await lockAdvisoryKeys(this.sql, materializationLockKeys(input))
      await this.assertCommitAbsent(input)
      const reader = new PgMaterializationStateReader(this.sql, input.commit.projectId)
      await this.assertSources(input.expected.sources, input.commit.projectId)
      const objectRevisions = await reader.effectiveObjectRevisions(
        input.expected.objects.map((expected) => expected.ref),
        true
      )
      for (const expected of input.expected.objects) {
        assertExpectedObjectRevision(
          objectRevisions.get(objectRefKey(expected.ref)) ?? null,
          expected
        )
      }
      const linkRevisions = await reader.effectiveLinkLastCommits(
        input.expected.links.map((expected) => expected.ref),
        true
      )
      for (const expected of input.expected.links) {
        assertExpectedLinkRevision(linkRevisions.get(linkRefKey(expected.ref)), expected)
      }
      const linkScopeRevisions = await reader.linkScopeRevisions(input.expected.linkScopes)
      for (const [index, expected] of input.expected.linkScopes.entries()) {
        assertExpectedLinkScopeRevision(linkScopeRevisions[index]?.fingerprint, expected)
      }
      const points = await reader.exactPoints(input.expected.points, true)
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
      const objects = uniqueSorted(request.objects, objectRefKey, objectRefSortKey)
      for (let offset = 0; offset < objects.length; offset += input.pageRows) {
        const states = await reader.objectStates(objects.slice(offset, offset + input.pageRows))
        yield { objects: states, links: [], linkScopes: [], points: [] }
      }
      const links = uniqueSorted(request.links, linkRefKey, linkRefSortKey)
      for (let offset = 0; offset < links.length; offset += input.pageRows) {
        const states = await reader.linkStates(links.slice(offset, offset + input.pageRows))
        yield { objects: [], links: states, linkScopes: [], points: [] }
      }
      for await (const refs of reader.incidentLinks(request.incidentObjects, input.pageRows)) {
        this.sessions.require(input.session)
        yield {
          objects: [],
          links: await reader.linkStates(refs),
          linkScopes: [],
          points: [],
        }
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
    beginMaterializationApply(session)
    await this.assertStagedCardinality(session)

    const { commit } = session.header
    const target = {
      work: session.stagedWork,
      projectId: commit.projectId,
      commitId: commit.id,
      committedAt: commit.committedAt,
    }
    const applied = await this.writer.applyStaged(target)
    // Below this no type can reach the statistics threshold, so a plan's table stays unread.
    if (applied.objectWrites >= STATISTICS_MINIMUM_CHANGES) {
      session.changedObjects = await this.writer.stagedObjectWritesByType(target)
    }
    session.changedLinks = applied.linkWrites
    session.changedUniqueValues = applied.uniqueValueWrites
    session.appliedEventCount = applied.eventCount
    return { eventCount: applied.eventCount }
  }

  async finalize(input: FinalizeMaterializationInput): Promise<ApplyMaterializationResult> {
    const session = this.sessions.require(input.session)
    await this.assertFinalization(session, input)
    for (const activation of input.finalization.sourceActivations) {
      await this.activateSource(session, activation)
    }
    // The next sparse projection must see the distribution of a newly published bulk load.
    // With empty/stale statistics, a link lookup can scan every edge sharing its target.
    await refreshObjectStatistics(this.sql, session.changedObjects)
    await refreshMaterializedStatistics(this.sql, "links", session.changedLinks)
    await refreshMaterializedStatistics(
      this.sql,
      "object_unique_values",
      session.changedUniqueValues
    )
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
    const rows = await this.sql<PgOntologySourceRow[]>`
      SELECT * FROM ontology_sources
      WHERE project_id = ${projectId}
        AND source_id = ANY(
          ${expectedSources.map((expected) => expected.source.projectionId)}::text[]
        )
        AND status = 'active'
      FOR UPDATE
    `
    const active = new Map(rows.map((row) => [row.source_id, row] as const))
    for (const expected of expectedSources) {
      this.assertSourceRow(expected, active.get(expected.source.projectionId) ?? null)
    }
  }

  private assertSourceRow(
    expected: MaterializationPlanHeader["expected"]["sources"][number],
    active: PgOntologySourceRow | null
  ): void {
    if (
      (active?.materialization_id ?? null) !== expected.activeMaterializationId ||
      (active?.last_commit_id ?? null) !== expected.lastCommitId
    ) {
      throw new MaterializationConflictError(
        "projection-fence",
        `Source '${expected.source.projectionId}' changed.`
      )
    }
  }

  private async assertFinalization(
    session: PgMaterializationSessionState,
    input: FinalizeMaterializationInput
  ): Promise<void> {
    const { commit } = session.header
    const { result } = input.finalization
    assertMaterializationFinalizationCorrelation(session, input)
    if (await this.sessions.hasCardinalityWork(session)) await this.assertFinalCardinality(session)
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
    if (commit.intent.kind === "projection") {
      if (result.kind !== "projection") return
      await this.sessions.assertClassificationCoverage(session)
      const counts = await this.sessions.projectionCounts(session)
      if (!counts || !sameCounts(result.counts, counts)) {
        invalidCorrelation("Projection result counts do not correlate with finalized work.")
      }
    }
  }

  /** Rejects a cardinality-one scope that two staged occupants claim, effective view first. */
  private async assertStagedCardinality(session: PgMaterializationSessionState): Promise<void> {
    if (session.work) {
      session.work.assertCardinality()
      return
    }

    const workId = session.plan!.versionId
    // Cardinality records are unique per view, scope and link: two occupied in one scope is the
    // violation, and only its scope needs reading back.
    const [violation] = await this.sql<
      { readonly major_order: number; readonly sort_one: string }[]
    >`
      SELECT major_order, sort_one
      FROM ${this.sql(PG_PLAN_WORK_TABLE)}
      WHERE work_id = ${workId} AND lane = 'cardinality'
        AND cardinality_occupied
      GROUP BY major_order, sort_one
      HAVING COUNT(*) > 1
      ORDER BY major_order, sort_one
      LIMIT 1
    `
    if (!violation) return
    const [scope] = await this.sql<{ readonly source_type_id: string; readonly link_id: string }[]>`
      SELECT payload->'ref'->'source'->>'objectTypeId' AS source_type_id,
        payload->'ref'->>'linkId' AS link_id
      FROM ${this.sql(PG_PLAN_WORK_TABLE)}
      WHERE work_id = ${workId} AND lane = 'cardinality'
        AND major_order = ${violation.major_order} AND sort_one = ${violation.sort_one}
      LIMIT 1
    `
    throw cardinalityViolation(
      violation.major_order === 0 ? "effective" : "candidate",
      scope?.source_type_id ?? "",
      scope?.link_id ?? ""
    )
  }

  private async assertFinalCardinality(session: PgMaterializationSessionState): Promise<void> {
    const mismatch = session.work
      ? await this.sessionCardinalityMismatch(session, session.work.cardinality)
      : await this.planCardinalityMismatch(session)
    if (mismatch) {
      invalidCorrelation(
        "Materialization cardinality work does not match the final effective link scope."
      )
    }
  }

  /** Whether a session's effective cardinality records differ from the links it wrote. */
  private async sessionCardinalityMismatch(
    session: PgMaterializationSessionState,
    records: readonly MaterializationCardinalityOccupantWorkRecord[]
  ): Promise<boolean> {
    const work = records
      .filter((record) => record.view === "effective")
      .map((record) => ({
        scope_sort_key: record.scopeSortKey,
        link_sort_key: record.linkSortKey,
        occupied: record.occupied,
        source_type_id: record.ref.source.objectTypeId,
        source_id: record.ref.source.primaryId,
        link_id: record.ref.linkId,
      }))
    const [mismatch] = await this.sql<{ readonly mismatch: number }[]>`
      WITH work AS (
        SELECT * FROM jsonb_to_recordset(${jsonParameter(this.sql, work)}::jsonb) AS work(
          scope_sort_key TEXT, link_sort_key TEXT, occupied BOOLEAN,
          source_type_id TEXT, source_id TEXT, link_id TEXT
        )
      ), scopes AS (
        SELECT DISTINCT scope_sort_key, source_type_id, source_id, link_id FROM work
      ), expected AS (
        SELECT scope_sort_key, link_sort_key FROM work WHERE occupied
      ), actual AS (
        SELECT scopes.scope_sort_key,
          ${this.sql.unsafe(linkSortExpression("links"))} AS link_sort_key
        FROM scopes
        JOIN links USING (source_type_id, source_id, link_id)
        WHERE links.project_id = ${session.header.commit.projectId}
      ), differences AS (
        (SELECT * FROM expected EXCEPT SELECT * FROM actual)
        UNION ALL
        (SELECT * FROM actual EXCEPT SELECT * FROM expected)
      )
      SELECT 1 AS mismatch FROM differences LIMIT 1
    `
    return mismatch !== undefined
  }

  private async planCardinalityMismatch(session: PgMaterializationSessionState): Promise<boolean> {
    // A mixed work table can hide a few occupied scopes among millions of other records.
    // Even ANALYZE can miss that population. Isolate it before planning the final join so
    // the planner sees a relation of scopes, without JSON/session selectivity guesses.
    // Session IDs are provider-generated UUIDs. Use unprepared statements for this private
    // identifier so each session does not leave a new statement in the connection cache.
    const table = `ontology_cardinality_${session.id.replaceAll("-", "")}`
    await this.sql.unsafe(
      `CREATE TEMP TABLE ${table} ON COMMIT DROP AS
        SELECT sort_one AS scope_sort_key, sort_two AS link_sort_key,
          cardinality_occupied AS occupied,
          payload->'ref'->'source'->>'objectTypeId' AS source_type_id,
          payload->'ref'->'source'->>'primaryId' AS source_id,
          payload->'ref'->>'linkId' AS link_id
        FROM ${PG_PLAN_WORK_TABLE}
        WHERE work_id = $1 AND lane = 'cardinality' AND major_order = 0`,
      [session.plan!.versionId]
    )
    await this.sql.unsafe(`ANALYZE ${table}`)
    // Apply already rejected a scope with two staged occupants; this checks what it wrote.
    const [mismatch] = await this.sql.unsafe<{ readonly mismatch: number }[]>(
      `WITH work AS (
        SELECT * FROM ${table}
      ), scopes AS (
        SELECT DISTINCT scope_sort_key, source_type_id, source_id, link_id FROM work
      ), expected AS (
        SELECT scope_sort_key, link_sort_key FROM work WHERE occupied
      ), actual AS (
        SELECT scopes.scope_sort_key,
          ${linkSortExpression("links")} AS link_sort_key
        FROM scopes
        JOIN links USING (source_type_id, source_id, link_id)
        WHERE links.project_id = $1
      ), differences AS (
        (SELECT * FROM expected EXCEPT SELECT * FROM actual)
        UNION ALL
        (SELECT * FROM actual EXCEPT SELECT * FROM expected)
      )
      SELECT 1 AS mismatch FROM differences LIMIT 1`,
      [session.header.commit.projectId]
    )
    await this.sql.unsafe(`DROP TABLE ${table}`)
    return mismatch !== undefined
  }

  /** A telemetry commit stages its own work: plans are a projection's. */
  private telemetrySummary(session: PgMaterializationSessionState, pointCount: number) {
    const { work } = session
    if (!work) invalidCorrelation("A telemetry commit stages its own work.")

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

  private async activateSource(
    session: PgMaterializationSessionState,
    activation: SourceActivationWrite
  ): Promise<void> {
    const { commit } = session.header
    assertSourceActivationCorrelation(session, activation)
    const candidate = await this.getSource(
      commit.projectId,
      activation.source.projectionId,
      activation.materializationId,
      true
    )
    if (!candidate || candidate.status !== "ready" || candidate.execution_token === null) {
      throw new MaterializationConflictError(
        "source-materialization",
        "Source activation candidate is missing or is not ready."
      )
    }
    await assertProjectionExecution(this.sql, {
      projectId: commit.projectId,
      sourceId: activation.source.projectionId,
      projectionRunId: activation.execution.projectionRunId,
      executionToken: activation.execution.executionToken,
    })
    if (
      candidate.projection_run_id !== activation.execution.projectionRunId ||
      candidate.execution_token !== activation.execution.executionToken ||
      candidate.projection_kind !== activation.projectionKind ||
      candidate.protocol !== activation.protocol ||
      candidate.dataset_id !== activation.datasetVersion.datasetId ||
      candidate.dataset_version_id !== activation.datasetVersion.versionId ||
      toIsoString(candidate.dataset_version_created_at) !== activation.datasetVersion.createdAt ||
      candidate.projection_revision !== activation.projectionRevision ||
      candidate.ownership_hash !== activation.ownershipHash ||
      candidate.ontology_revision !== activation.ontologyRevision ||
      candidate.ready_at === null ||
      activation.updatedAt < toIsoString(candidate.ready_at)
    ) {
      invalidCorrelation("Source activation does not match its ready candidate identity.")
    }
    const previous = await this.getActiveSource(
      commit.projectId,
      activation.source.projectionId,
      true
    )
    this.assertSourceRow(activation.expected, previous)
    await activateSourceRoots(this.sql, commit.projectId, candidate, activation)
    if (previous) {
      assertPinnedDatasetWatermark(
        {
          datasetId: previous.dataset_id,
          versionId: previous.dataset_version_id,
          createdAt: toIsoString(previous.dataset_version_created_at),
        },
        activation.datasetVersion,
        "Source activation"
      )
      if (activation.updatedAt < toIsoString(previous.updated_at)) {
        invalidCorrelation("Source activation cannot precede the active materialization update.")
      }
      const superseded = await this.sql<{ readonly materialization_id: string }[]>`
        UPDATE ontology_sources
        SET status = 'superseded', execution_token = NULL,
          terminal_at = ${activation.updatedAt}, updated_at = ${activation.updatedAt}
        WHERE project_id = ${commit.projectId}
          AND source_id = ${activation.source.projectionId}
          AND materialization_id = ${previous.materialization_id}
          AND status = 'active'
          AND last_commit_id IS NOT DISTINCT FROM ${activation.expected.lastCommitId}
        RETURNING materialization_id
      `
      if (superseded.length !== 1) {
        throw new MaterializationConflictError(
          "projection-fence",
          `Source '${activation.source.projectionId}' changed.`
        )
      }
    }
    let activated: readonly { readonly materialization_id: string }[]
    try {
      activated = await this.sql<{ readonly materialization_id: string }[]>`
        UPDATE ontology_sources
        SET status = 'active', execution_token = NULL,
          activated_at = ${activation.updatedAt}, last_commit_id = ${activation.lastCommitId},
          updated_at = ${activation.updatedAt}
        WHERE project_id = ${commit.projectId}
          AND source_id = ${activation.source.projectionId}
          AND materialization_id = ${activation.materializationId}
          AND status = 'ready'
          AND execution_token = ${activation.execution.executionToken}
        RETURNING materialization_id
      `
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new MaterializationConflictError(
          "projection-fence",
          `Source '${activation.source.projectionId}' changed.`
        )
      }
      throw error
    }
    if (activated.length !== 1) {
      throw new MaterializationConflictError(
        "source-materialization",
        "Source activation candidate changed."
      )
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
        ${jsonParameter(this.sql, input.finalization.result)}, ${commit.committedAt}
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

  private async getActiveSource(
    projectId: string,
    sourceId: string,
    lock = false
  ): Promise<PgOntologySourceRow | null> {
    const lockFragment = lock ? this.sql`FOR UPDATE` : this.sql``
    const [row] = await this.sql<PgOntologySourceRow[]>`
      SELECT * FROM ontology_sources
      WHERE project_id = ${projectId} AND source_id = ${sourceId} AND status = 'active'
      ${lockFragment}
    `
    return row ?? null
  }

  private async getSource(
    projectId: string,
    sourceId: string,
    materializationId: string,
    lock = false
  ): Promise<PgOntologySourceRow | null> {
    const lockFragment = lock ? this.sql`FOR UPDATE` : this.sql``
    const [row] = await this.sql<PgOntologySourceRow[]>`
      SELECT * FROM ontology_sources
      WHERE project_id = ${projectId}
        AND source_id = ${sourceId}
        AND materialization_id = ${materializationId}
      ${lockFragment}
    `
    return row ?? null
  }
}

function materializationLockKeys(header: MaterializationPlanHeader): string[] {
  const { commit, expected } = header
  const origin = originColumns(commit.origin)
  return [
    ontologyLockKey("commit-id", commit.projectId, commit.id),
    ontologyLockKey("commit-idempotency", commit.projectId, commit.idempotencyKey),
    ...(origin.runId === null
      ? []
      : [
          ontologyLockKey(
            "commit-origin",
            commit.projectId,
            origin.kind,
            origin.runId,
            origin.batchOrdinal === null ? "" : String(origin.batchOrdinal)
          ),
        ]),
    ...expected.sources.map((value) =>
      ontologyLockKey("source", commit.projectId, value.source.projectionId)
    ),
    ...expected.objects.map((value) =>
      ontologyLockKey("object", commit.projectId, objectRefKey(value.ref))
    ),
    ...expected.links.map((value) =>
      ontologyLockKey("link", commit.projectId, linkRefKey(value.ref))
    ),
    ...expected.linkScopes.map((value) =>
      ontologyLockKey(
        "link-scope",
        commit.projectId,
        value.source.objectTypeId,
        value.source.primaryId,
        value.linkId
      )
    ),
    ...expected.points.map((value) =>
      ontologyLockKey("point", commit.projectId, telemetryPointKey(value.series, value.at))
    ),
  ]
}

const STATISTICS_MINIMUM_CHANGES = 1_000

/** Keep the first bulk publication queryable without analyzing every small subsequent delta.
 * Expression indexes make full ANALYZE expensive. Only a substantial current publication
 * forces synchronous work. Autovacuum accumulates smaller writes separately; its modification
 * count can still include a previous transaction's manually analyzed writes at this point. */
async function refreshMaterializedStatistics(
  sql: SQLClient,
  table: string,
  changed: number
): Promise<void> {
  if (changed < STATISTICS_MINIMUM_CHANGES) return
  const [state] = await sql<{ rows: number }[]>`
    SELECT reltuples AS rows FROM pg_class WHERE oid=${table}::regclass`
  // At least doubling a small table changes its distribution, however few rows that took.
  if (
    !state ||
    state.rows <= 0 ||
    changed >= state.rows ||
    changed >= Math.max(10_000, state.rows * 0.1)
  )
    await sql.unsafe(`ANALYZE ${table}`)
}

/**
 * A substantial publication refreshes the parent too, as it always has: autovacuum never analyzes a
 * partitioned parent, and its statistics plan queries that read across types. A smaller one only
 * refreshes partitions it changed substantially, which autovacuum may not reach before the next
 * projection. A routine update must not: ANALYZE over a partition's expression statistics takes
 * seconds, and a thousand changed rows in ten thousand took five times as long with it. Autovacuum
 * analyzes a partition once 2% of it changed (see `ensureObjectPartition`), and an ANALYZE here
 * resets that count, so the same change is never analyzed twice.
 */
async function refreshObjectStatistics(
  sql: SQLClient,
  changes: ReadonlyMap<string, number>
): Promise<void> {
  const total = [...changes.values()].reduce((sum, changed) => sum + changed, 0)
  if (total < STATISTICS_MINIMUM_CHANGES) return

  const [parent] = await sql<{ rows: number }[]>`
    SELECT reltuples AS rows FROM pg_class WHERE oid = 'objects'::regclass`
  if (!parent || parent.rows <= 0 || total >= Math.max(10_000, parent.rows * 0.1)) {
    await sql.unsafe("ANALYZE objects")
    return
  }
  for (const [objectTypeId, changed] of changes) {
    if (changed < STATISTICS_MINIMUM_CHANGES) continue
    await refreshMaterializedStatistics(
      sql,
      await objectStatisticsTable(sql, objectTypeId),
      changed
    )
  }
}

/** A type's rows are in its partition, or in the default until its first preparation. */
async function objectStatisticsTable(sql: SQLClient, objectTypeId: string): Promise<string> {
  const partition = objectPartitionName(objectTypeId)
  const [row] = await sql<
    { found: string | null }[]
  >`SELECT to_regclass(${partition})::text AS found`
  return row?.found ? partition : "objects_default"
}
