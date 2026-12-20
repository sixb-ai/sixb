import {
  MaterializationConflictError,
  type OntologyObjectRef,
} from "@sixb/core/internal/materialization"
import {
  materializationApplyPhase,
  materializationPlanKindRank,
  ProviderMaterializationSessionState,
  type ProviderMaterializationTransactionLifecycle,
  prepareMaterializationWork,
} from "@sixb/core/internal/ontology-storage-provider"
import type {
  MaterializationPlanHeader,
  MaterializationPlanWorkRecord,
  MaterializationSession,
  MaterializationVectorChange,
  StageMaterializationWorkInput,
} from "@sixb/core/storage"
import type { SQLClient } from "../pg-client"
import {
  assertReplacementPlanCoverage,
  PG_PLAN_WORK_TABLE,
  type PgReplacementPlan,
  replacementPlanCounts,
} from "./replacement-plans"
import { PgSessionWork, type PgStagedWork, vectorChangeRef } from "./session-work"
import { jsonParameter } from "./shared"

export interface PgOntologyTransactionContext {
  readonly id: object
  readonly materializations: ProviderMaterializationTransactionLifecycle
  active: boolean
}

export class PgMaterializationSessionState extends ProviderMaterializationSessionState {
  changedObjects: ReadonlyMap<string, number> = new Map()
  changedLinks = 0
  changedUniqueValues = 0
  /** Work staged on the session; null when it is bound to a plan, which holds it. */
  readonly work: PgSessionWork | null

  constructor(
    header: MaterializationPlanHeader,
    transactionId: object,
    readonly plan: PgReplacementPlan | null
  ) {
    super(header, transactionId)
    this.work = plan ? null : new PgSessionWork()
  }

  get stagedWork(): PgStagedWork {
    return this.work ?? { planVersionId: this.plan!.versionId }
  }
}

export class PgMaterializationSessions {
  private readonly sessions = new WeakMap<object, PgMaterializationSessionState>()
  private readonly live = new Set<PgMaterializationSessionState>()

  constructor(
    private readonly sql: SQLClient,
    private readonly context: PgOntologyTransactionContext | null
  ) {}

  assertTransaction(): void {
    if (this.context?.active) return
    throw new MaterializationConflictError(
      "effective-state",
      "Materialization sessions require an active storage transaction."
    )
  }

  create(
    header: MaterializationPlanHeader,
    plan: PgReplacementPlan | null
  ): PgMaterializationSessionState {
    this.assertTransaction()
    const context = this.context!
    const session = new PgMaterializationSessionState(structuredClone(header), context.id, plan)
    this.sessions.set(session.providerToken, session)
    this.live.add(session)
    context.materializations.register(session.providerToken)
    return session
  }

  require(session: MaterializationSession): PgMaterializationSessionState {
    const value = this.sessions.get(session.providerToken)
    if (
      !value ||
      !value.active ||
      !this.context?.active ||
      value.transactionId !== this.context.id
    ) {
      throw new MaterializationConflictError(
        "effective-state",
        "Materialization session is inactive."
      )
    }
    return value
  }

  /**
   * Ends a session without sending SQL. A session's own work lives in memory, and a plan's rows
   * outlive it: maintenance deletes them once the candidate moved on. The failure that ends a
   * session early may be a statement PostgreSQL already aborted the transaction for: anything sent
   * after it fails with 25P02 and replaces the original error, a retryable 40001 included.
   */
  discard(session: PgMaterializationSessionState): void {
    session.active = false
    this.live.delete(session)
    this.context?.materializations.complete(session.providerToken)
  }

  deactivateAll(): void {
    for (const session of this.live) session.active = false
    this.live.clear()
  }

  stage(input: StageMaterializationWorkInput): void {
    const session = this.require(input.session)
    const records = prepareMaterializationWork(session, input)
    if (records.length === 0) return

    // `prepareMaterializationWork` refuses a plan-bound session: this one keeps its own work.
    session.work!.add(records)
  }

  /** Staged object upserts and deletes of profiled types, or of objects with a stored vector. */
  async *vectorChangePages(
    session: PgMaterializationSessionState,
    objectTypeIds: readonly string[],
    pageRows: number
  ): AsyncIterable<readonly MaterializationVectorChange[]> {
    if (objectTypeIds.length === 0) {
      const [stored] = await this.sql`
        SELECT 1 FROM object_vectors WHERE project_id = ${session.header.commit.projectId} LIMIT 1
      `
      if (!stored) return
    }

    if (session.work) {
      yield* this.sessionVectorChangePages(session, session.work, objectTypeIds, pageRows)
    } else {
      yield* this.planVectorChangePages(session, objectTypeIds, pageRows)
    }
  }

  private async *sessionVectorChangePages(
    session: PgMaterializationSessionState,
    work: PgSessionWork,
    objectTypeIds: readonly string[],
    pageRows: number
  ): AsyncIterable<readonly MaterializationVectorChange[]> {
    const profiled = new Set(objectTypeIds)
    for (const kind of ["object-delete", "object-upsert"] as const) {
      const changes: readonly MaterializationVectorChange[] = work.items(kind)
      const unprofiled = changes
        .map(vectorChangeRef)
        .filter((ref) => !profiled.has(ref.objectTypeId))
      const stored = await this.storedVectorRefs(session.header.commit.projectId, unprofiled)
      const selected = changes.filter((change) => {
        const ref = vectorChangeRef(change)
        return profiled.has(ref.objectTypeId) || stored.has(vectorRefKey(ref))
      })

      for (let offset = 0; offset < selected.length; offset += pageRows) {
        this.require(session.publicSession())
        yield selected.slice(offset, offset + pageRows)
      }
    }
  }

  /** Which of these objects hold a stored vector, by `vectorRefKey`. */
  private async storedVectorRefs(
    projectId: string,
    refs: readonly OntologyObjectRef[]
  ): Promise<ReadonlySet<string>> {
    if (refs.length === 0) return new Set()

    const requested = refs.map((ref) => ({
      object_type_id: ref.objectTypeId,
      primary_id: ref.primaryId,
    }))
    const rows = await this.sql<{ readonly object_type_id: string; readonly primary_id: string }[]>`
      SELECT DISTINCT stored.object_type_id, stored.primary_id
      FROM jsonb_to_recordset(${jsonParameter(this.sql, requested)}::jsonb)
        AS requested(object_type_id TEXT, primary_id TEXT)
      JOIN object_vectors AS stored
        ON stored.project_id = ${projectId}
       AND stored.object_type_id = requested.object_type_id
       AND stored.primary_id = requested.primary_id
    `
    return new Set(
      rows.map((row) =>
        vectorRefKey({ objectTypeId: row.object_type_id, primaryId: row.primary_id })
      )
    )
  }

  private async *planVectorChangePages(
    session: PgMaterializationSessionState,
    objectTypeIds: readonly string[],
    pageRows: number
  ): AsyncIterable<readonly MaterializationVectorChange[]> {
    const workId = session.plan!.versionId
    // Each kind is one range of the lane index, paged in its order.
    for (const kind of ["object-delete", "object-upsert"] as const) {
      let after: readonly [string, string, string] = ["", "", ""]
      while (true) {
        this.require(session.publicSession())
        const rows = await this.sql<
          {
            readonly sort_one: string
            readonly sort_two: string
            readonly record_key: string
            readonly payload: unknown
          }[]
        >`
          WITH changes AS (
            SELECT sort_one, sort_two, record_key, payload,
              COALESCE(payload->'item'->'value'->'row'->'ref', payload->'item'->'value'->'ref')
                AS ref
            FROM ${this.sql(PG_PLAN_WORK_TABLE)}
            WHERE work_id = ${workId} AND lane = 'apply'
              AND major_order = ${materializationApplyPhase(kind)}
              AND minor_order = ${materializationPlanKindRank(kind)}
              AND (sort_one, sort_two, record_key) > (${after[0]}, ${after[1]}, ${after[2]})
          )
          SELECT sort_one, sort_two, record_key, payload FROM changes
          WHERE ref->>'objectTypeId' = ANY(${[...objectTypeIds]}::text[])
            OR EXISTS (
              SELECT 1 FROM object_vectors
              WHERE project_id = ${session.header.commit.projectId}
                AND object_type_id = changes.ref->>'objectTypeId'
                AND primary_id = changes.ref->>'primaryId'
            )
          ORDER BY sort_one, sort_two, record_key
          LIMIT ${pageRows}
        `
        if (rows.length === 0) break
        const last = rows[rows.length - 1]!
        after = [last.sort_one, last.sort_two, last.record_key]
        yield rows.map(
          (row) => (row.payload as MaterializationPlanWorkRecord).item
        ) as MaterializationVectorChange[]
      }
    }
  }

  async hasCardinalityWork(session: PgMaterializationSessionState): Promise<boolean> {
    if (session.work) return session.work.cardinality.length > 0

    const [row] = await this.sql`
      SELECT 1 FROM ${this.sql(PG_PLAN_WORK_TABLE)}
      WHERE work_id = ${session.plan!.versionId} AND lane = 'cardinality'
      LIMIT 1
    `
    return row !== undefined
  }

  async assertClassificationCoverage(session: PgMaterializationSessionState): Promise<void> {
    if (session.plan) await assertReplacementPlanCoverage(this.sql, session.plan)
  }

  async projectionCounts(session: PgMaterializationSessionState) {
    return session.plan ? replacementPlanCounts(this.sql, session.plan.versionId) : null
  }
}

function vectorRefKey(ref: OntologyObjectRef): string {
  return JSON.stringify([ref.objectTypeId, ref.primaryId])
}
