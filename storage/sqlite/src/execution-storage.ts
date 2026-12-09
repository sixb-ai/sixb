import type { Database } from "bun:sqlite"
import {
  compareExecutionCreation,
  type ExecutionStorageRow,
  executionRecordFromStorageRow,
  executionRecordToStorageRow,
  prepareExecutionRecord,
} from "@sixb/core/internal/execution-storage"
import type {
  CreateExecutionInput,
  ExecutionDescendant,
  ExecutionRecord,
  ExecutionStorage,
  ListExecutionDescendantsInput,
  ListSessionExecutionsInput,
  SessionExecutions,
  ShareSessionStorage,
} from "@sixb/core/storage"
import { ExecutionStorageError } from "@sixb/core/storage"
import type { SqliteAuthStorage } from "./auth-storage"

export class SqliteExecutionStorage implements ExecutionStorage {
  constructor(
    private readonly db: Database,
    private readonly auth: SqliteAuthStorage,
    private readonly shareSessions: Pick<ShareSessionStorage, "getById">
  ) {}

  async create(input: CreateExecutionInput): Promise<ExecutionRecord> {
    const record = await prepareExecutionRecord(input, {
      auth: this.auth,
      getExecution: (params) => this.getById(params),
      getShareSession: (params) => this.shareSessions.getById(params),
    })
    const row = executionRecordToStorageRow(record)

    try {
      this.db
        .query(
          `
          INSERT INTO executions (
            project_id,
            id,
            executor_kind,
            executor_id,
            source_kind,
            source_id,
            requested_by_user_id,
            requested_by_service_account_id,
            requester_group_ids,
            correlation_id,
            parent_execution_id,
            authority_kind,
            authority_user_id,
            authority_service_account_id,
            authority_session_id,
            authority_access_token_id,
            authority_primitive_kind,
            authority_primitive_id,
            authority_kernel_operation,
            authority_delegation_kind,
            authority_delegation_id,
            authority_delegation_session_id,
            created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `
        )
        .run(
          row.projectId,
          row.id,
          row.executorKind,
          row.executorId,
          row.sourceKind,
          row.sourceId,
          row.requestedByUserId,
          row.requestedByServiceAccountId,
          JSON.stringify(row.requesterGroupIds),
          row.correlationId,
          row.parentExecutionId,
          row.authorityKind,
          row.authorityUserId,
          row.authorityServiceAccountId,
          row.authoritySessionId,
          row.authorityAccessTokenId,
          row.authorityPrimitiveKind,
          row.authorityPrimitiveId,
          row.authorityKernelOperation,
          row.authorityDelegationKind,
          row.authorityDelegationId,
          row.authorityDelegationSessionId,
          row.createdAt.toISOString()
        )
    } catch (error) {
      if (isDuplicateExecutionError(error)) {
        throw new ExecutionStorageError(
          "duplicate_execution",
          `[SixbSqlite] Execution '${record.id}' already exists in project '${record.projectId}'.`,
          { cause: error }
        )
      }
      throw error
    }

    return executionRecordFromStorageRow(row)
  }

  async createMany(inputs: readonly CreateExecutionInput[]): Promise<readonly ExecutionRecord[]> {
    const created: ExecutionRecord[] = []
    for (const input of inputs) created.push(await this.create(input))
    return created
  }

  async getById(params: {
    readonly projectId: string
    readonly id: string
  }): Promise<ExecutionRecord | null> {
    const row = this.db
      .query(
        `
        SELECT *
        FROM executions
        WHERE project_id = ? AND id = ?
      `
      )
      .get(params.projectId, params.id) as SqliteExecutionRow | null

    return row ? sqliteExecutionRecord(row) : null
  }

  async listBySession(input: ListSessionExecutionsInput): Promise<SessionExecutions> {
    const sessionColumn =
      input.session.type === "user" ? "authority_session_id" : "authority_delegation_session_id"

    // A run a workflow node started has a parent run. A workflow a step requested sits under its
    // run's execution too, but has none.
    const children = input.excludeWorkflowChildren
      ? `AND NOT (
          child.executor_kind = 'workflow'
          AND EXISTS (
            SELECT 1
            FROM workflow_runs run
            WHERE run.project_id = child.project_id
              AND run.execution_id = child.id
              AND run.parent_run_id IS NOT NULL
          )
        )`
      : ""

    // The queue is ordered by depth, so the walk takes roots, then their children level by level,
    // the earliest first, and the limit stops it: a large tree costs no more than the rows
    // returned. CROSS JOIN keeps the walk driven by the rows found: statistics taken on a small
    // ledger choose to scan every child.
    const rows = this.db
      .query(
        `
        WITH RECURSIVE tree AS (
          SELECT roots.*, 0 AS depth
          FROM (
            SELECT *
            FROM executions
            WHERE project_id = ?
              AND ${sessionColumn} = ?
              AND parent_execution_id IS NULL
              AND created_at >= ?
              AND created_at < ?
            ORDER BY created_at, id
            LIMIT ?
          ) roots
          UNION ALL
          SELECT child.*, tree.depth + 1
          FROM tree
          CROSS JOIN executions child
            ON child.project_id = tree.project_id
            AND child.parent_execution_id = tree.id
            ${children}
          ORDER BY depth, created_at, id
          LIMIT ?
        )
        SELECT * FROM tree
      `
      )
      .all(
        input.projectId,
        input.session.id,
        input.from.toISOString(),
        input.to.toISOString(),
        input.limit + 1,
        input.limit + 1
      ) as SqliteExecutionRow[]

    // Rows come out in walk order, so the first `limit` are the ones the contract keeps.
    const kept = rows.slice(0, input.limit).map(sqliteExecutionRecord)
    return {
      executions: kept.sort(compareExecutionCreation),
      truncated: rows.length > input.limit,
    }
  }

  async listDescendants(
    input: ListExecutionDescendantsInput
  ): Promise<readonly ExecutionDescendant[]> {
    if (input.executionIds.length === 0) return []
    const ids = [...new Set(input.executionIds)]

    // UNION, not UNION ALL: an execution asked about may sit below another one asked about, and
    // the walk would otherwise reach what it caused twice.
    const rows = this.db
      .query(
        `
        WITH RECURSIVE tree(id, parent_id) AS (
          SELECT child.id, child.parent_execution_id
          FROM executions child
          WHERE child.project_id = ?
            AND child.parent_execution_id IN (SELECT value FROM json_each(?))
          UNION
          SELECT child.id, child.parent_execution_id
          FROM tree
          CROSS JOIN executions child
            ON child.project_id = ?
            AND child.parent_execution_id = tree.id
        )
        SELECT id, parent_id
        FROM tree
        WHERE id NOT IN (SELECT value FROM json_each(?))
        ORDER BY id
      `
      )
      .all(input.projectId, JSON.stringify(ids), input.projectId, JSON.stringify(ids)) as {
      id: string
      parent_id: string
    }[]

    return rows.map((row) => ({ id: row.id, parentId: row.parent_id }))
  }
}

/** An `executions` row as its record, for any store that reads executions alongside its own rows. */
export function sqliteExecutionRecord(row: SqliteExecutionRow): ExecutionRecord {
  return executionRecordFromStorageRow(toStorageRow(row))
}

function toStorageRow(row: SqliteExecutionRow): ExecutionStorageRow {
  return {
    projectId: row.project_id,
    id: row.id,
    executorKind: row.executor_kind,
    executorId: row.executor_id,
    sourceKind: row.source_kind,
    sourceId: row.source_id,
    requestedByUserId: row.requested_by_user_id,
    requestedByServiceAccountId: row.requested_by_service_account_id,
    requesterGroupIds: JSON.parse(row.requester_group_ids),
    correlationId: row.correlation_id,
    parentExecutionId: row.parent_execution_id,
    authorityKind: row.authority_kind,
    authorityUserId: row.authority_user_id,
    authorityServiceAccountId: row.authority_service_account_id,
    authoritySessionId: row.authority_session_id,
    authorityAccessTokenId: row.authority_access_token_id,
    authorityPrimitiveKind: row.authority_primitive_kind,
    authorityPrimitiveId: row.authority_primitive_id,
    authorityKernelOperation: row.authority_kernel_operation,
    authorityDelegationKind: row.authority_delegation_kind,
    authorityDelegationId: row.authority_delegation_id,
    authorityDelegationSessionId: row.authority_delegation_session_id,
    createdAt: new Date(row.created_at),
  }
}

function isDuplicateExecutionError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes("UNIQUE constraint failed: executions.project_id, executions.id")
  )
}

export interface SqliteExecutionRow {
  readonly project_id: string
  readonly id: string
  readonly executor_kind: ExecutionStorageRow["executorKind"]
  readonly executor_id: string
  readonly source_kind: ExecutionStorageRow["sourceKind"]
  readonly source_id: string
  readonly requested_by_user_id: string | null
  readonly requested_by_service_account_id: string | null
  readonly requester_group_ids: string
  readonly correlation_id: string
  readonly parent_execution_id: string | null
  readonly authority_kind: ExecutionStorageRow["authorityKind"]
  readonly authority_user_id: string | null
  readonly authority_service_account_id: string | null
  readonly authority_session_id: string | null
  readonly authority_access_token_id: string | null
  readonly authority_primitive_kind: ExecutionStorageRow["authorityPrimitiveKind"]
  readonly authority_primitive_id: string | null
  readonly authority_kernel_operation: ExecutionStorageRow["authorityKernelOperation"]
  readonly authority_delegation_kind: ExecutionStorageRow["authorityDelegationKind"]
  readonly authority_delegation_id: string | null
  readonly authority_delegation_session_id: string | null
  readonly created_at: string
}
