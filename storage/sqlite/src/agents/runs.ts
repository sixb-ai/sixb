import type { Database } from "bun:sqlite"
import {
  agentRunEndCancelsCalls,
  agentRunMayHoldCalls,
  assertAgentRunExecution,
  assertAgentRunFinishPayload,
  assertAwaitingApprovalFinish,
  assertConversationAgentRunSpec,
  assertConversationThreadRow,
  assertCreateSubagentRunInput,
  assertStartsOnComputer,
  assertSubagentThreadTakesRun,
  assertTurnInThreadPlace,
  newSubagentThreadRecord,
  parseAgentRunWork,
  serializeAgentRunWork,
  subagentRunMatchesCreateInput,
} from "@sixb/core/internal/agent-run-storage-provider"
import { AGENT_MESSAGE_CONTENT_VERSION } from "@sixb/core/internal/agents"
import { serializeSixbFailure } from "@sixb/core/internal/errors"
import {
  AGENT_RUN_FAILURE_CODES,
  type AgentRunRecord,
  type AgentRunStepWork,
  type AgentRunStore,
  AgentStorageError,
  type ConfirmAgentRunExecutionOwnershipInput,
  type ConversationAgentRunRecord,
  type CreateAgentRunInput,
  type CreateSubagentRunInput,
  type ExecutionStorage,
  type FinishAgentRunInput,
  type FinishQueuedAgentRunInput,
  type ListAgentRunsInput,
  type ListAgentRunsResult,
  type ListLatestAgentRunsInput,
  type ListThreadSubagentsInput,
  type ReclaimAgentRunInput,
  type RequestAgentRunCancelInput,
  type SaveAgentRunWorkInput,
  type StartAgentRunInput,
  type SubagentRunRecord,
} from "@sixb/core/storage"
import {
  appendRunListFilters,
  hasEmptyStatuses,
  queryRunList,
  type SqliteValue,
} from "../run-list-query"
import { isUniqueConstraintError } from "../storage-errors"
import { sqliteHoldsRun } from "./approvals"
import { type AgentRunRow, type AgentThreadRow, rowToRunRecord, rowToThreadRecord } from "./rows"

const SQLITE_RUN_ID_BATCH_SIZE = 500

export class SqliteAgentRunStore implements AgentRunStore {
  constructor(
    private readonly db: Database,
    private readonly executions: ExecutionStorage
  ) {}

  async create(input: CreateAgentRunInput): Promise<ConversationAgentRunRecord> {
    assertConversationAgentRunSpec(input.spec, "SixbSqlite")
    const createdAt = input.createdAt ?? new Date()
    await assertAgentRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
    })

    return this.db
      .transaction(() => {
        const thread = this.db
          .query(
            "SELECT id, kind, active_run_id, runs_on FROM agent_threads WHERE project_id = ? AND id = ?"
          )
          .get(input.projectId, input.threadId) as Pick<
          AgentThreadRow,
          "id" | "kind" | "active_run_id" | "runs_on"
        > | null

        if (!thread) {
          throw new AgentStorageError(
            "thread_not_found",
            `[SixbSqlite] Agent thread '${input.threadId}' not found for project '${input.projectId}'.`
          )
        }
        assertConversationThreadRow(thread, "takes turns", "SixbSqlite")
        if (thread.active_run_id !== null) {
          throw new AgentStorageError(
            "active_run_exists",
            `[SixbSqlite] Agent thread '${input.threadId}' already has an active run '${thread.active_run_id}'.`
          )
        }
        assertTurnInThreadPlace(thread.runs_on, input.spec, input.threadId, "SixbSqlite")

        try {
          this.db
            .query(
              `
            INSERT INTO agent_runs (
              project_id,
              id,
              execution_id,
              kind,
              thread_id,
              trigger_message_id,
              spec,
              status,
              attempt,
              created_at
            ) VALUES (?, ?, ?, 'conversation', ?, ?, ?, 'queued', 0, ?)
          `
            )
            .run(
              input.projectId,
              input.id,
              input.executionId,
              input.threadId,
              input.triggerMessageId,
              JSON.stringify(input.spec),
              createdAt.toISOString()
            )
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw new AgentStorageError(
              "duplicate_id",
              `[SixbSqlite] Agent run '${input.id}' already exists for project '${input.projectId}'.`
            )
          }

          throw error
        }

        this.db
          .query(
            "UPDATE agent_threads SET active_run_id = ?, updated_at = ? WHERE project_id = ? AND id = ?"
          )
          .run(input.id, createdAt.toISOString(), input.projectId, input.threadId)

        const created = this.requireRun(input.projectId, input.id)
        if (created.kind !== "conversation") {
          throw new Error(
            `[SixbSqlite] Agent run insert '${input.id}' returned the wrong run kind.`
          )
        }
        return created
      })
      .immediate()
  }

  async createSubagent(input: CreateSubagentRunInput): Promise<SubagentRunRecord> {
    assertCreateSubagentRunInput(input, "SixbSqlite")
    const execution = await assertAgentRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
    })

    return this.db
      .transaction(() => {
        const parentRow = this.db
          .query("SELECT * FROM agent_runs WHERE project_id = ? AND id = ?")
          .get(input.projectId, input.parentRunId) as AgentRunRow | null
        if (!parentRow || parentRow.kind !== "conversation") {
          throw new AgentStorageError(
            "run_not_found",
            `[SixbSqlite] Parent Agent run '${input.parentRunId}' was not found.`
          )
        }

        const existingRow = this.db
          .query("SELECT * FROM agent_runs WHERE project_id = ? AND id = ?")
          .get(input.projectId, input.id) as AgentRunRow | null
        if (existingRow) {
          const existing = rowToRunRecord(existingRow)
          if (subagentRunMatchesCreateInput(existing, input)) return existing
          throw new AgentStorageError(
            "duplicate_id",
            `[SixbSqlite] Subagent run '${input.id}' already exists with different immutable inputs.`
          )
        }
        if (parentRow.status !== "running") {
          throw new AgentStorageError(
            "invalid_state",
            `[SixbSqlite] Parent Agent run '${parentRow.id}' is not running (status '${parentRow.status}').`
          )
        }
        if (
          execution.source.type !== "execution" ||
          execution.source.executionId !== parentRow.execution_id
        ) {
          throw new AgentStorageError(
            "invalid_input",
            `[SixbSqlite] Subagent execution '${execution.id}' is not a child of parent execution '${parentRow.execution_id}'.`
          )
        }
        if (parentRow.execution_token !== input.parentExecutionToken) {
          throw new AgentStorageError(
            "execution_lost",
            `[SixbSqlite] Parent Agent run '${parentRow.id}' is no longer owned by this execution.`
          )
        }

        const count = this.db
          .query(
            `SELECT COUNT(*) AS count FROM agent_runs
           WHERE project_id = ? AND parent_run_id = ? AND status IN ('queued', 'running')`
          )
          .get(input.projectId, input.parentRunId) as { count: number }
        if (count.count >= input.maxActiveChildren) {
          throw new AgentStorageError(
            "active_child_limit",
            `[SixbSqlite] Agent run '${parentRow.id}' already has ${count.count} active subagents.`
          )
        }

        const createdAt = input.createdAt ?? new Date()
        try {
          this.claimChildThread(input, parentRow, createdAt)
          this.db
            .query(
              `
            INSERT INTO agent_runs (
              project_id, id, execution_id, kind, thread_id, trigger_message_id, parent_run_id,
              spawn_key, spec, status, attempt, created_at
            ) VALUES (?, ?, ?, 'subagent', ?, ?, ?, ?, ?, 'queued', 0, ?)
          `
            )
            .run(
              input.projectId,
              input.id,
              input.executionId,
              input.thread.id,
              input.trigger.id,
              input.parentRunId,
              input.spawnKey,
              JSON.stringify(input.spec),
              createdAt.toISOString()
            )
          this.db
            .query(
              `
            INSERT INTO agent_messages (
              project_id, id, thread_id, run_id, role, seq, parts, metadata, content_version,
              created_at
            ) VALUES (
              ?, ?, ?, ?, 'user',
              (SELECT COALESCE(MAX(seq), 0) + 1 FROM agent_messages
                WHERE project_id = ? AND thread_id = ?),
              ?, ?, ?, ?
            )
          `
            )
            .run(
              input.projectId,
              input.trigger.id,
              input.thread.id,
              input.id,
              input.projectId,
              input.thread.id,
              JSON.stringify(input.trigger.parts),
              input.trigger.metadata === undefined ? null : JSON.stringify(input.trigger.metadata),
              AGENT_MESSAGE_CONTENT_VERSION,
              createdAt.toISOString()
            )
        } catch (error) {
          if (isUniqueConstraintError(error)) {
            throw new AgentStorageError(
              "duplicate_id",
              `[SixbSqlite] Subagent run '${input.id}' conflicts with an existing durable spawn.`
            )
          }
          throw error
        }

        const created = this.requireRun(input.projectId, input.id)
        if (created.kind !== "subagent") {
          throw new Error(`[SixbSqlite] Subagent insert '${input.id}' returned the wrong run kind.`)
        }
        return created
      })
      .immediate()
  }

  async start(input: StartAgentRunInput): Promise<AgentRunRecord> {
    const startedAt = input.startedAt ?? new Date()
    return this.db
      .transaction(() => {
        const run = this.requireStatus(input.projectId, input.id, "queued")
        if (input.onComputer) {
          const thread = this.db
            .query(
              "SELECT computer_id AS id, computer_folder AS folder FROM agent_threads WHERE project_id = ? AND id = ?"
            )
            .get(input.projectId, run.thread_id) as { id: string; folder: string } | null
          assertStartsOnComputer(
            rowToRunRecord(run),
            thread?.id ? thread : undefined,
            input.onComputer,
            "SixbSqlite"
          )
        }
        this.db
          .query(
            `
          UPDATE agent_runs
          SET
            status = 'running',
            model_id = ?,
            attempt = 1,
            execution_token = ?,
            execution_lease_expires_at = ?,
            started_at = ?
          WHERE project_id = ? AND id = ?
        `
          )
          .run(
            input.modelId ?? null,
            input.execution.token,
            input.execution.leaseExpiresAt.toISOString(),
            startedAt.toISOString(),
            input.projectId,
            input.id
          )

        return this.requireRun(input.projectId, input.id)
      })
      .immediate()
  }

  async finishQueued(input: FinishQueuedAgentRunInput): Promise<AgentRunRecord> {
    const completedAt = input.completedAt ?? new Date()
    return this.db
      .transaction(() => {
        const run = this.requireStatus(input.projectId, input.id, "queued")
        this.db
          .query(
            `
          UPDATE agent_runs
          SET status = ?, error = ?, completed_at = ?
          WHERE project_id = ? AND id = ?
        `
          )
          .run(
            input.status,
            input.error === undefined
              ? null
              : serializeSixbFailure(input.error, AGENT_RUN_FAILURE_CODES),
            completedAt.toISOString(),
            input.projectId,
            input.id
          )
        this.releaseThread(run, completedAt)
        return this.requireRun(input.projectId, input.id)
      })
      .immediate()
  }

  async reclaim(input: ReclaimAgentRunInput): Promise<AgentRunRecord> {
    return this.db
      .transaction(() => {
        const run = this.requireRunning(input.projectId, input.id)
        if (
          input.ifLapsedBy &&
          run.execution_lease_expires_at !== null &&
          new Date(run.execution_lease_expires_at).getTime() > input.ifLapsedBy.getTime()
        ) {
          throw new AgentStorageError(
            "invalid_state",
            `[SixbSqlite] Agent run '${input.id}' is still held by its runner, whose lease has not lapsed.`
          )
        }
        this.db
          .query(
            `
          UPDATE agent_runs
          SET
            attempt = attempt + 1,
            execution_token = ?,
            execution_lease_expires_at = ?
          WHERE project_id = ? AND id = ?
        `
          )
          .run(
            input.execution.token,
            input.execution.leaseExpiresAt.toISOString(),
            input.projectId,
            input.id
          )

        return this.requireRun(input.projectId, input.id)
      })
      .immediate()
  }

  async confirmExecutionOwnership(
    input: ConfirmAgentRunExecutionOwnershipInput
  ): Promise<AgentRunRecord> {
    return this.db
      .transaction(() => {
        const run = this.requireRunning(input.projectId, input.id)
        if (run.execution_token !== input.executionToken) {
          throw new AgentStorageError(
            "execution_lost",
            `[SixbSqlite] Execution token is no longer current on agent run '${input.id}'.`
          )
        }
        this.db
          .query(
            `
          UPDATE agent_runs
          SET execution_lease_expires_at = MAX(execution_lease_expires_at, ?)
          WHERE project_id = ? AND id = ?
        `
          )
          .run(input.leaseExpiresAt.toISOString(), input.projectId, input.id)
        return this.requireRun(input.projectId, input.id)
      })
      .immediate()
  }

  async saveWork(input: SaveAgentRunWorkInput): Promise<void> {
    this.db
      .transaction(() => {
        const run = this.requireRunning(input.projectId, input.id)
        if (run.execution_token !== input.executionToken) {
          throw new AgentStorageError(
            "execution_lost",
            `[SixbSqlite] Execution token is no longer current on agent run '${input.id}'.`
          )
        }

        const save = this.db.query(
          `INSERT INTO agent_run_work (project_id, run_id, step, messages) VALUES (?, ?, ?, ?)
           ON CONFLICT (project_id, run_id, step) DO UPDATE SET messages = excluded.messages
           WHERE ?`
        )
        for (const { step, messages, ended } of input.steps) {
          save.run(input.projectId, input.id, step, serializeAgentRunWork(messages), ended)
        }
      })
      .immediate()
  }

  async getWork(params: { projectId: string; id: string }): Promise<readonly AgentRunStepWork[]> {
    const rows = this.db
      .query(
        "SELECT step, messages FROM agent_run_work WHERE project_id = ? AND run_id = ? ORDER BY step"
      )
      .all(params.projectId, params.id) as { step: number; messages: string }[]
    return rows.map(({ step, messages }) => ({ step, messages: parseAgentRunWork(messages) }))
  }

  async requestCancel(input: RequestAgentRunCancelInput): Promise<AgentRunRecord> {
    return this.db
      .transaction(() => {
        this.db
          .query(
            `
          UPDATE agent_runs
          SET cancel_requested_at = ?
          WHERE project_id = ? AND id = ? AND status = 'running' AND cancel_requested_at IS NULL
        `
          )
          .run((input.at ?? new Date()).toISOString(), input.projectId, input.id)
        return this.requireRun(input.projectId, input.id)
      })
      .immediate()
  }

  async finish(input: FinishAgentRunInput): Promise<AgentRunRecord> {
    const completedAt = input.completedAt ?? new Date()
    const errorValue =
      input.status === "succeeded" || input.error === undefined
        ? null
        : serializeSixbFailure(input.error, AGENT_RUN_FAILURE_CODES)

    return this.db
      .transaction(() => {
        const run = this.requireRunning(input.projectId, input.id)

        if (run.execution_token !== input.executionToken) {
          throw new AgentStorageError(
            "execution_lost",
            `[SixbSqlite] Execution token is no longer current on agent run '${input.id}'.`
          )
        }
        assertAgentRunFinishPayload(run.kind, input, run.id, "SixbSqlite")
        if (input.finishReason === "awaiting_approval") {
          assertAwaitingApprovalFinish({
            runId: input.id,
            status: input.status,
            holdsApproval: sqliteHoldsRun(this.db, input.projectId, input.id),
            prefix: "SixbSqlite",
          })
        }

        this.db
          .query(
            `
          UPDATE agent_runs
          SET
            status = ?,
            model_id = COALESCE(?, model_id),
            finish_reason = ?,
            error = ?,
            diagnostics = ?,
            result = ?,
            execution_token = NULL,
            execution_lease_expires_at = NULL,
            completed_at = ?
          WHERE project_id = ? AND id = ?
        `
          )
          .run(
            input.status,
            input.modelId ?? null,
            input.finishReason ?? null,
            errorValue,
            input.diagnostics === undefined ? null : JSON.stringify(input.diagnostics),
            input.status === "succeeded" && input.result !== undefined
              ? JSON.stringify(input.result)
              : null,
            completedAt.toISOString(),
            input.projectId,
            input.id
          )

        this.db
          .query("DELETE FROM agent_run_work WHERE project_id = ? AND run_id = ?")
          .run(input.projectId, input.id)

        this.releaseThread(run, completedAt)
        const record = rowToRunRecord(run)
        if (agentRunMayHoldCalls(record) && agentRunEndCancelsCalls(record, input)) {
          this.cancelApprovals(record, completedAt)
        }

        return this.requireRun(input.projectId, input.id)
      })
      .immediate()
  }

  /**
   * Cancels the calls still waiting as the run ends, a late one included. A turn then never resumes
   * on the rest; a child leaves its turn's.
   */
  private cancelApprovals(run: AgentRunRecord, completedAt: Date): void {
    this.db
      .query(
        `UPDATE agent_approvals SET status = 'cancelled'
         WHERE project_id = ? AND status = 'pending' AND (run_id = ? OR caller_run_id = ?)`
      )
      .run(run.projectId, run.id, run.id)
    if (run.kind !== "conversation") return
    this.db
      .query(
        `UPDATE agent_approvals SET turn_stopped_at = ?
         WHERE project_id = ? AND run_id = ?
           AND reported_in_message_id IS NULL AND turn_stopped_at IS NULL`
      )
      .run(completedAt.toISOString(), run.projectId, run.id)
  }

  async getById(params: { projectId: string; id: string }): Promise<AgentRunRecord | null> {
    const row = this.db
      .query("SELECT * FROM agent_runs WHERE project_id = ? AND id = ?")
      .get(params.projectId, params.id) as AgentRunRow | null

    return row ? rowToRunRecord(row) : null
  }

  async getByIds(params: {
    projectId: string
    ids: readonly string[]
  }): Promise<readonly AgentRunRecord[]> {
    const ids = [...new Set(params.ids)]
    if (ids.length === 0) {
      return []
    }

    const rows: AgentRunRow[] = []
    for (let offset = 0; offset < ids.length; offset += SQLITE_RUN_ID_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + SQLITE_RUN_ID_BATCH_SIZE)
      const placeholders = batch.map(() => "?").join(", ")
      rows.push(
        ...(this.db
          .query(`SELECT * FROM agent_runs WHERE project_id = ? AND id IN (${placeholders})`)
          .all(params.projectId, ...batch) as AgentRunRow[])
      )
    }
    const byId = new Map(rows.map((row) => [row.id, rowToRunRecord(row)]))
    return ids.flatMap((id) => {
      const run = byId.get(id)
      return run ? [run] : []
    })
  }

  async listThreadSubagents(
    input: ListThreadSubagentsInput
  ): Promise<readonly SubagentRunRecord[]> {
    // Reached through the turns of the conversation, by thread, then each turn's children by key
    // or, for a finish reason, by `idx_agent_runs_paused_on_question`.
    const filters: string[] = []
    const args: SqliteValue[] = [input.projectId, input.threadId]
    if (input.spawnKey !== undefined) {
      filters.push("AND child.spawn_key = ?")
      args.push(input.spawnKey)
    }
    if (input.finishReason !== undefined) {
      filters.push("AND child.finish_reason = ?")
      args.push(input.finishReason)
    }
    if (input.retainedTurnsOnly) {
      filters.push(
        "AND EXISTS (SELECT 1 FROM agent_messages m WHERE m.project_id = turn.project_id AND m.thread_id = turn.thread_id AND m.id = turn.trigger_message_id)"
      )
    }
    args.push(input.limit ?? 100)

    const rows = this.db
      .query(
        `SELECT child.* FROM agent_runs turn
         JOIN agent_runs child
           ON child.project_id = turn.project_id AND child.parent_run_id = turn.id
         WHERE turn.project_id = ? AND turn.thread_id = ? AND child.kind = 'subagent'
           ${filters.join(" ")}
         ORDER BY COALESCE(turn.started_at, turn.created_at) DESC, turn.id DESC,
           child.created_at DESC, child.id DESC
         LIMIT ?`
      )
      .all(...args) as AgentRunRow[]
    return rows.flatMap((row) => {
      const run = rowToRunRecord(row)
      return run.kind === "subagent" ? [run] : []
    })
  }

  async latestByThread(input: ListLatestAgentRunsInput): Promise<readonly AgentRunRecord[]> {
    if (input.threadIds.length === 0) return []

    const rows = this.db
      .query(
        `
        SELECT * FROM (
          SELECT *, ROW_NUMBER() OVER (
            PARTITION BY thread_id
            ORDER BY created_at DESC, id DESC
          ) AS thread_rank
          FROM agent_runs
          WHERE project_id = ? AND thread_id IN (SELECT value FROM json_each(?))
        )
        WHERE thread_rank = 1
      `
      )
      .all(input.projectId, JSON.stringify(input.threadIds)) as AgentRunRow[]

    return rows.map(rowToRunRecord)
  }

  async list(input: ListAgentRunsInput): Promise<ListAgentRunsResult> {
    if (hasEmptyStatuses(input) || input.kinds?.length === 0) {
      return { runs: [], hasMore: false, total: 0 }
    }

    const whereClauses = ["project_id = ?"]
    const args: SqliteValue[] = [input.projectId]

    if (input.kinds) {
      whereClauses.push(`kind IN (${input.kinds.map(() => "?").join(", ")})`)
      args.push(...input.kinds)
    }

    if (input.threadId) {
      whereClauses.push("thread_id = ?")
      args.push(input.threadId)
    }

    if (input.parentRunId) {
      whereClauses.push("parent_run_id = ?")
      args.push(input.parentRunId)
    }

    if (input.excludeComputerTurns) {
      whereClauses.push("json_extract(spec, '$.runsOn') IS NOT 'computer'")
    }

    appendRunListFilters(whereClauses, args, input, "COALESCE(started_at, created_at)")

    const { rows, total, hasMore } = queryRunList<AgentRunRow>({
      db: this.db,
      tableName: "agent_runs",
      whereClauses,
      args,
      order: input.order,
      limit: input.limit,
      offset: input.offset,
    })

    return { runs: rows.map(rowToRunRecord), hasMore, total }
  }

  private requireRunning(projectId: string, id: string): AgentRunRow {
    return this.requireStatus(projectId, id, "running")
  }

  private requireStatus(
    projectId: string,
    id: string,
    status: AgentRunRecord["status"]
  ): AgentRunRow {
    const row = this.db
      .query("SELECT * FROM agent_runs WHERE project_id = ? AND id = ?")
      .get(projectId, id) as AgentRunRow | null

    if (!row) {
      throw new AgentStorageError(
        "run_not_found",
        `[SixbSqlite] Agent run '${id}' not found for project '${projectId}'.`
      )
    }

    if (row.status !== status) {
      throw new AgentStorageError(
        "invalid_state",
        `[SixbSqlite] Agent run '${id}' is not ${status} (status '${row.status}').`
      )
    }

    return row
  }

  /**
   * The child's thread: its first run creates it, owned by the conversation's owner; a later run
   * takes it while it is idle. Either way the run is its active run.
   */
  private claimChildThread(
    input: CreateSubagentRunInput,
    parent: AgentRunRow,
    createdAt: Date
  ): void {
    if (!input.thread.create) {
      const row = this.db
        .query("SELECT * FROM agent_threads WHERE project_id = ? AND id = ?")
        .get(input.projectId, input.thread.id) as AgentThreadRow | null
      assertSubagentThreadTakesRun(
        row ? rowToThreadRecord(row) : null,
        input,
        parent.thread_id ?? "",
        "SixbSqlite"
      )
      this.db
        .query(
          `
          UPDATE agent_threads
          SET active_run_id = ?, message_count = message_count + 1,
            message_revision = message_revision + 1, last_message_at = ?, updated_at = ?
          WHERE project_id = ? AND id = ?
        `
        )
        .run(
          input.id,
          createdAt.toISOString(),
          createdAt.toISOString(),
          input.projectId,
          input.thread.id
        )
      return
    }

    const conversation = this.db
      .query("SELECT * FROM agent_threads WHERE project_id = ? AND id = ?")
      .get(input.projectId, parent.thread_id) as AgentThreadRow | null
    if (!conversation) {
      throw new AgentStorageError(
        "thread_not_found",
        `[SixbSqlite] Agent thread '${parent.thread_id}' not found for project '${input.projectId}'.`
      )
    }

    const thread = newSubagentThreadRecord(input, rowToThreadRecord(conversation), createdAt)
    this.db
      .query(
        `
        INSERT INTO agent_threads (
          project_id, id, kind, parent_thread_id, parent_run_id, spawn_key, owner_principal_type,
          owner_principal_id, status, active_run_id, last_message_at, message_count,
          message_revision, created_at, updated_at
        ) VALUES (?, ?, 'subagent', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `
      )
      .run(
        thread.projectId,
        thread.id,
        conversation.id,
        input.parentRunId,
        input.spawnKey,
        thread.ownerPrincipal.type,
        thread.ownerPrincipal.id,
        thread.status,
        input.id,
        createdAt.toISOString(),
        thread.messageCount,
        createdAt.toISOString(),
        createdAt.toISOString()
      )
  }

  /** A turn releases its conversation, a child run its own thread. */
  private releaseThread(run: AgentRunRow, completedAt: Date): void {
    this.db
      .query(
        `
        UPDATE agent_threads
        SET active_run_id = NULL, updated_at = ?
        WHERE project_id = ? AND id = ? AND active_run_id = ?
      `
      )
      .run(completedAt.toISOString(), run.project_id, run.thread_id, run.id)
  }

  private requireRun(projectId: string, id: string): AgentRunRecord {
    const row = this.db
      .query("SELECT * FROM agent_runs WHERE project_id = ? AND id = ?")
      .get(projectId, id) as AgentRunRow | null

    if (!row) {
      throw new AgentStorageError(
        "run_not_found",
        `[SixbSqlite] Agent run '${id}' not found for project '${projectId}'.`
      )
    }

    return rowToRunRecord(row)
  }
}
