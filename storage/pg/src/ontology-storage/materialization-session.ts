import {
  MaterializationConflictError,
  type OntologyObjectRef,
} from "@sixb/core/internal/materialization"
import {
  ProviderMaterializationSessionState,
  type ProviderMaterializationTransactionLifecycle,
  prepareMaterializationWork,
} from "@sixb/core/internal/ontology-storage-provider"
import type {
  MaterializationPlanHeader,
  MaterializationSession,
  MaterializationVectorChange,
  StageMaterializationWorkInput,
} from "@sixb/core/storage"
import type { SQLClient } from "../pg-client"
import type { PgEventLogTransaction } from "../pg-event-log-storage"
import { PgSessionWork, vectorChangeRef } from "./session-work"
import { jsonParameter } from "./shared"
import type { PgTableChanges } from "./statistics"

export interface PgOntologyTransactionContext {
  readonly id: object
  readonly materializations: ProviderMaterializationTransactionLifecycle
  /** Rows the transaction changed, whose statistics the storage keeps current once it commits. */
  readonly changes: PgTableChanges
  /** The project's log, as this transaction writes it. */
  readonly events: PgEventLogTransaction
  /** Whether the storage was refreshing statistics as the transaction started. */
  readonly statisticsRefreshing: boolean
  active: boolean
}

export class PgMaterializationSessionState extends ProviderMaterializationSessionState {
  /** What it staged since it last applied. */
  work = new PgSessionWork()
  /** What the commit's events say of the execution it runs under. */
  correlationId = ""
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

  create(header: MaterializationPlanHeader): PgMaterializationSessionState {
    this.assertTransaction()
    const context = this.context!
    const session = new PgMaterializationSessionState(structuredClone(header), context.id)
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
   * Ends a session without sending SQL: its work lives in memory. The failure that ends a session
   * early may be a statement PostgreSQL already aborted the transaction for: anything sent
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
    if (records.length > 0) session.work.add(records)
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

    const profiled = new Set(objectTypeIds)
    for (const kind of ["object-delete", "object-upsert"] as const) {
      const changes: readonly MaterializationVectorChange[] = session.work.items(kind)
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
}

function vectorRefKey(ref: OntologyObjectRef): string {
  return JSON.stringify([ref.objectTypeId, ref.primaryId])
}
