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
import { jsonbText, replaceUnstorable } from "../jsonb"
import { renewPgLease } from "../lease-renewal"
import type { SQLClient, SqlParameter } from "../pg-client"
import { appendRunListFilters, hasEmptyStatuses, queryRunList } from "../run-list-query"
import { isUniqueViolation } from "../storage-errors"
import type { PgStoreClient } from "../transactions"
import { pgHoldsRun } from "./approvals"
import { type AgentRunRow, type AgentThreadRow, rowToRunRecord, rowToThreadRecord } from "./rows"
import { runConversationTransaction } from "./transactions"

const PG_RUN_ID_BATCH_SIZE = 10_000

export class PgAgentRunStore implements AgentRunStore {
  constructor(
    private readonly sql: PgStoreClient,
    private readonly executions: ExecutionStorage,
    /** Where renewals run: a connection of their own, so they never wait behind work. */
    private readonly leases: PgStoreClient = sql
  ) {}

  async create(input: CreateAgentRunInput): Promise<ConversationAgentRunRecord> {
    assertConversationAgentRunSpec(input.spec, "SixbPg")
    const createdAt = input.createdAt ?? new Date()
    await assertAgentRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
    })

    try {
      return await runConversationTransaction(this.sql, async (tx) => {
        const [thread] = await tx<
          Pick<AgentThreadRow, "id" | "kind" | "active_run_id" | "runs_on">[]
        >`
          SELECT id, kind, active_run_id, runs_on FROM agent_threads
          WHERE project_id = ${input.projectId} AND id = ${input.threadId}
          FOR UPDATE
        `

        if (!thread) {
          throw new AgentStorageError(
            "thread_not_found",
            `[SixbPg] Agent thread '${input.threadId}' not found for project '${input.projectId}'.`
          )
        }
        assertConversationThreadRow(thread, "takes turns", "SixbPg")
        if (thread.active_run_id !== null) {
          throw new AgentStorageError(
            "active_run_exists",
            `[SixbPg] Agent thread '${input.threadId}' already has an active run '${thread.active_run_id}'.`
          )
        }
        assertTurnInThreadPlace(thread.runs_on, input.spec, input.threadId, "SixbPg")

        const [row] = await tx<AgentRunRow[]>`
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
          ) VALUES (
            ${input.projectId},
            ${input.id},
            ${input.executionId},
            ${"conversation"},
            ${input.threadId},
            ${input.triggerMessageId},
            ${JSON.stringify(input.spec)}::text::jsonb,
            ${"queued"},
            ${0},
            ${createdAt}
          )
          RETURNING *
        `

        await tx`
          UPDATE agent_threads SET active_run_id = ${input.id}, updated_at = ${createdAt}
          WHERE project_id = ${input.projectId} AND id = ${input.threadId}
        `

        const created = rowToRunRecord(row)
        if (created.kind !== "conversation") {
          throw new Error(`[SixbPg] Agent run insert '${input.id}' returned the wrong run kind.`)
        }
        return created
      })
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AgentStorageError(
          "duplicate_id",
          `[SixbPg] Agent run '${input.id}' already exists for project '${input.projectId}'.`
        )
      }

      throw error
    }
  }

  async createSubagent(input: CreateSubagentRunInput): Promise<SubagentRunRecord> {
    assertCreateSubagentRunInput(input, "SixbPg")
    const execution = await assertAgentRunExecution({
      executions: this.executions,
      projectId: input.projectId,
      executionId: input.executionId,
      runId: input.id,
    })

    try {
      return await runConversationTransaction(this.sql, async (tx) => {
        const [parent] = await tx<AgentRunRow[]>`
          SELECT * FROM agent_runs
          WHERE project_id = ${input.projectId} AND id = ${input.parentRunId}
          FOR UPDATE
        `
        if (!parent || parent.kind !== "conversation") {
          throw new AgentStorageError(
            "run_not_found",
            `[SixbPg] Parent Agent run '${input.parentRunId}' was not found.`
          )
        }

        const [existingRow] = await tx<AgentRunRow[]>`
          SELECT * FROM agent_runs
          WHERE project_id = ${input.projectId} AND id = ${input.id}
        `
        if (existingRow) {
          const existing = rowToRunRecord(existingRow)
          if (subagentRunMatchesCreateInput(existing, input)) return existing
          throw new AgentStorageError(
            "duplicate_id",
            `[SixbPg] Subagent run '${input.id}' already exists with different immutable inputs.`
          )
        }
        if (parent.status !== "running") {
          throw new AgentStorageError(
            "invalid_state",
            `[SixbPg] Parent Agent run '${parent.id}' is not running (status '${parent.status}').`
          )
        }
        if (
          execution.source.type !== "execution" ||
          execution.source.executionId !== parent.execution_id
        ) {
          throw new AgentStorageError(
            "invalid_input",
            `[SixbPg] Subagent execution '${execution.id}' is not a child of parent execution '${parent.execution_id}'.`
          )
        }
        if (parent.execution_token !== input.parentExecutionToken) {
          throw new AgentStorageError(
            "execution_lost",
            `[SixbPg] Parent Agent run '${parent.id}' is no longer owned by this execution.`
          )
        }

        const [countRow] = await tx<{ count: string | number }[]>`
          SELECT COUNT(*)::bigint AS count FROM agent_runs
          WHERE project_id = ${input.projectId}
            AND parent_run_id = ${input.parentRunId}
            AND status IN (${"queued"}, ${"running"})
        `
        const activeChildren = Number(countRow?.count ?? 0)
        if (activeChildren >= input.maxActiveChildren) {
          throw new AgentStorageError(
            "active_child_limit",
            `[SixbPg] Agent run '${parent.id}' already has ${activeChildren} active subagents.`
          )
        }

        const createdAt = input.createdAt ?? new Date()
        await claimChildThread(tx, input, parent, createdAt)
        const [row] = await tx<AgentRunRow[]>`
          INSERT INTO agent_runs (
            project_id, id, execution_id, kind, thread_id, trigger_message_id, parent_run_id,
            spawn_key, spec, status, attempt, created_at
          ) VALUES (
            ${input.projectId}, ${input.id}, ${input.executionId}, ${"subagent"},
            ${input.thread.id}, ${input.trigger.id}, ${input.parentRunId}, ${input.spawnKey},
            ${JSON.stringify(input.spec)}::text::jsonb,
            ${"queued"}, ${0}, ${createdAt}
          )
          RETURNING *
        `
        await tx`
          INSERT INTO agent_messages (
            project_id, id, thread_id, run_id, role, seq, parts, metadata, content_version,
            created_at
          ) VALUES (
            ${input.projectId}, ${input.trigger.id}, ${input.thread.id}, ${input.id}, ${"user"},
            (SELECT COALESCE(MAX(seq), 0) + 1 FROM agent_messages
              WHERE project_id = ${input.projectId} AND thread_id = ${input.thread.id}),
            ${jsonbText(input.trigger.parts)}::text::jsonb,
            ${input.trigger.metadata === undefined ? null : JSON.stringify(input.trigger.metadata)}::text::jsonb,
            ${AGENT_MESSAGE_CONTENT_VERSION}, ${createdAt}
          )
        `
        const created = rowToRunRecord(row)
        if (created.kind !== "subagent") {
          throw new Error(`[SixbPg] Subagent insert '${input.id}' returned the wrong run kind.`)
        }
        return created
      })
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AgentStorageError(
          "duplicate_id",
          `[SixbPg] Subagent run '${input.id}' conflicts with an existing durable spawn.`
        )
      }
      throw error
    }
  }

  async start(input: StartAgentRunInput): Promise<AgentRunRecord> {
    const startedAt = input.startedAt ?? new Date()
    return runConversationTransaction(this.sql, async (tx) => {
      const run = await this.lockStatus(tx, input.projectId, input.id, "queued")
      if (input.onComputer) {
        // A move locks this run first, so it landed already or waits for this start.
        const [thread] = await tx<{ id: string | null; folder: string }[]>`
          SELECT computer_id AS id, computer_folder AS folder FROM agent_threads
          WHERE project_id = ${input.projectId} AND id = ${run.thread_id}
        `
        assertStartsOnComputer(
          rowToRunRecord(run),
          thread?.id ? { id: thread.id, folder: thread.folder } : undefined,
          input.onComputer,
          "SixbPg"
        )
      }
      const [row] = await tx<AgentRunRow[]>`
        UPDATE agent_runs
        SET
          status = ${"running"},
          model_id = ${input.modelId ?? null},
          attempt = ${1},
          execution_token = ${input.execution.token},
          execution_lease_expires_at = ${input.execution.leaseExpiresAt},
          started_at = ${startedAt}
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `
      return rowToRunRecord(row)
    })
  }

  async finishQueued(input: FinishQueuedAgentRunInput): Promise<AgentRunRecord> {
    const completedAt = input.completedAt ?? new Date()
    return runConversationTransaction(this.sql, async (tx) => {
      const run = await this.lockStatus(tx, input.projectId, input.id, "queued")
      const [row] = await tx<AgentRunRow[]>`
        UPDATE agent_runs
        SET
          status = ${input.status},
          error = ${input.error === undefined ? null : replaceUnstorable(serializeSixbFailure(input.error, AGENT_RUN_FAILURE_CODES))}::text::jsonb,
          completed_at = ${completedAt}
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `
      await this.releaseThread(tx, run, completedAt)
      return rowToRunRecord(row)
    })
  }

  async reclaim(input: ReclaimAgentRunInput): Promise<AgentRunRecord> {
    return runConversationTransaction(this.sql, async (tx) => {
      const run = await this.lockRunning(tx, input.projectId, input.id)
      if (
        input.ifLapsedBy &&
        run.execution_lease_expires_at !== null &&
        new Date(run.execution_lease_expires_at).getTime() > input.ifLapsedBy.getTime()
      ) {
        throw new AgentStorageError(
          "invalid_state",
          `[SixbPg] Agent run '${input.id}' is still held by its runner, whose lease has not lapsed.`
        )
      }
      const [row] = await tx<AgentRunRow[]>`
        UPDATE agent_runs
        SET
          attempt = attempt + 1,
          execution_token = ${input.execution.token},
          execution_lease_expires_at = ${input.execution.leaseExpiresAt}
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `

      return rowToRunRecord(row)
    })
  }

  async confirmExecutionOwnership(
    input: ConfirmAgentRunExecutionOwnershipInput
  ): Promise<AgentRunRecord> {
    return renewPgLease(this.leases, async (tx) => {
      const run = await this.lockRunning(tx, input.projectId, input.id)
      if (run.execution_token !== input.executionToken) {
        throw new AgentStorageError(
          "execution_lost",
          `[SixbPg] Execution token is no longer current on agent run '${input.id}'.`
        )
      }

      const [row] = await tx<AgentRunRow[]>`
        UPDATE agent_runs
        SET execution_lease_expires_at = GREATEST(
          execution_lease_expires_at,
          ${input.leaseExpiresAt}
        )
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `
      return rowToRunRecord(row)
    })
  }

  async saveWork(input: SaveAgentRunWorkInput): Promise<void> {
    // The run's row is locked, so work saved late never lands after the run's end dropped it.
    await runConversationTransaction(this.sql, async (tx) => {
      const run = await this.lockRunning(tx, input.projectId, input.id)
      if (run.execution_token !== input.executionToken) {
        throw new AgentStorageError(
          "execution_lost",
          `[SixbPg] Execution token is no longer current on agent run '${input.id}'.`
        )
      }

      for (const { step, messages, ended } of input.steps) {
        await tx`
          INSERT INTO agent_run_work (project_id, run_id, step, messages)
          VALUES (${input.projectId}, ${input.id}, ${step}, ${serializeAgentRunWork(messages)})
          ON CONFLICT (project_id, run_id, step) DO UPDATE SET messages = EXCLUDED.messages
          WHERE ${ended}::boolean
        `
      }
    })
  }

  async getWork(params: { projectId: string; id: string }): Promise<readonly AgentRunStepWork[]> {
    const rows = await this.sql<{ step: number; messages: string }[]>`
      SELECT step, messages FROM agent_run_work
      WHERE project_id = ${params.projectId} AND run_id = ${params.id}
      ORDER BY step
    `
    return rows.map(({ step, messages }) => ({ step, messages: parseAgentRunWork(messages) }))
  }

  async requestCancel(input: RequestAgentRunCancelInput): Promise<AgentRunRecord> {
    const [updated] = await this.sql<AgentRunRow[]>`
      UPDATE agent_runs
      SET cancel_requested_at = ${input.at ?? new Date()}
      WHERE project_id = ${input.projectId} AND id = ${input.id}
        AND status = 'running' AND cancel_requested_at IS NULL
      RETURNING *
    `
    if (updated) return rowToRunRecord(updated)
    const current = await this.getById(input)
    if (!current) {
      throw new AgentStorageError(
        "run_not_found",
        `[SixbPg] Agent run '${input.id}' not found for project '${input.projectId}'.`
      )
    }
    return current
  }

  async finish(input: FinishAgentRunInput): Promise<AgentRunRecord> {
    const completedAt = input.completedAt ?? new Date()
    const errorValue =
      input.status === "succeeded" || input.error === undefined
        ? null
        : replaceUnstorable(serializeSixbFailure(input.error, AGENT_RUN_FAILURE_CODES))

    return runConversationTransaction(this.sql, async (tx) => {
      const run = await this.lockRunning(tx, input.projectId, input.id)

      assertAgentRunFinishPayload(run.kind, input, run.id, "SixbPg")

      if (run.execution_token !== input.executionToken) {
        throw new AgentStorageError(
          "execution_lost",
          `[SixbPg] Execution token is no longer current on agent run '${input.id}'.`
        )
      }
      if (input.finishReason === "awaiting_approval") {
        assertAwaitingApprovalFinish({
          runId: input.id,
          status: input.status,
          holdsApproval: await pgHoldsRun(tx, input.projectId, input.id),
          prefix: "SixbPg",
        })
      }

      const [row] = await tx<AgentRunRow[]>`
        UPDATE agent_runs
        SET
          status = ${input.status},
          model_id = COALESCE(${input.modelId ?? null}, model_id),
          finish_reason = ${input.finishReason ?? null},
          error = ${errorValue}::text::jsonb,
          diagnostics = ${input.diagnostics === undefined ? null : JSON.stringify(input.diagnostics)}::text::jsonb,
          result = ${input.status === "succeeded" && input.result !== undefined ? jsonbText(input.result) : null}::text::jsonb,
          execution_token = ${null},
          execution_lease_expires_at = ${null},
          completed_at = ${completedAt}
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `
      await tx`
        DELETE FROM agent_run_work
        WHERE project_id = ${input.projectId} AND run_id = ${input.id}
      `

      await this.releaseThread(tx, run, completedAt)
      const record = rowToRunRecord(run)
      if (agentRunMayHoldCalls(record) && agentRunEndCancelsCalls(record, input)) {
        await cancelFinishedRunApprovals(tx, record, completedAt)
      }

      return rowToRunRecord(row)
    })
  }

  async getById(params: { projectId: string; id: string }): Promise<AgentRunRecord | null> {
    const [row] = await this.sql<AgentRunRow[]>`
      SELECT * FROM agent_runs WHERE project_id = ${params.projectId} AND id = ${params.id}
    `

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
    for (let offset = 0; offset < ids.length; offset += PG_RUN_ID_BATCH_SIZE) {
      const batch = ids.slice(offset, offset + PG_RUN_ID_BATCH_SIZE)
      const placeholders = batch.map((_, index) => `$${index + 2}`).join(", ")
      rows.push(
        ...(await this.sql.unsafe<AgentRunRow[]>(
          `SELECT * FROM agent_runs WHERE project_id = $1 AND id IN (${placeholders})`,
          [params.projectId, ...batch] as SqlParameter[]
        ))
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
    const rows = await this.sql<AgentRunRow[]>`
      SELECT child.* FROM agent_runs turn
      JOIN agent_runs child
        ON child.project_id = turn.project_id AND child.parent_run_id = turn.id
      WHERE turn.project_id = ${input.projectId}
        AND turn.thread_id = ${input.threadId}
        AND child.kind = 'subagent'
        ${input.spawnKey === undefined ? this.sql`` : this.sql`AND child.spawn_key = ${input.spawnKey}`}
        ${input.finishReason === undefined ? this.sql`` : this.sql`AND child.finish_reason = ${input.finishReason}`}
        ${
          input.retainedTurnsOnly
            ? this.sql`AND EXISTS (
                SELECT 1 FROM agent_messages m
                WHERE m.project_id = turn.project_id
                  AND m.thread_id = turn.thread_id
                  AND m.id = turn.trigger_message_id
              )`
            : this.sql``
        }
      ORDER BY COALESCE(turn.started_at, turn.created_at) DESC, turn.id DESC,
        child.created_at DESC, child.id DESC
      LIMIT ${input.limit ?? 100}
    `
    return rows.flatMap((row) => {
      const run = rowToRunRecord(row)
      return run.kind === "subagent" ? [run] : []
    })
  }

  async latestByThread(input: ListLatestAgentRunsInput): Promise<readonly AgentRunRecord[]> {
    if (input.threadIds.length === 0) return []

    const rows = await this.sql<AgentRunRow[]>`
      SELECT DISTINCT ON (thread_id) *
      FROM agent_runs
      WHERE project_id = ${input.projectId}
        AND thread_id = ANY(${[...input.threadIds]}::text[])
      ORDER BY thread_id, created_at DESC, id DESC
    `

    return rows.map(rowToRunRecord)
  }

  async list(input: ListAgentRunsInput): Promise<ListAgentRunsResult> {
    if (hasEmptyStatuses(input) || input.kinds?.length === 0) {
      return { runs: [], hasMore: false, total: 0 }
    }

    const whereClauses = ["project_id = $1"]
    const params: SqlParameter[] = [input.projectId]
    let index = 2

    if (input.kinds) {
      whereClauses.push(`kind = ANY($${index++}::text[])`)
      params.push(input.kinds as string[])
    }

    if (input.threadId) {
      whereClauses.push(`thread_id = $${index++}`)
      params.push(input.threadId)
    }

    if (input.parentRunId) {
      whereClauses.push(`parent_run_id = $${index++}`)
      params.push(input.parentRunId)
    }

    if (input.excludeComputerTurns) {
      whereClauses.push("spec->>'runsOn' IS DISTINCT FROM 'computer'")
    }

    appendRunListFilters(whereClauses, params, input, "COALESCE(started_at, created_at)")

    const { rows, total, hasMore } = await queryRunList<AgentRunRow>({
      sql: this.sql,
      tableName: "agent_runs",
      ...(readsFewRuns(input) ? { work: "short" as const } : {}),
      whereClauses,
      params,
      order: input.order,
      limit: input.limit,
      offset: input.offset,
    })

    return { runs: rows.map(rowToRunRecord), hasMore, total }
  }

  private lockRunning(sql: SQLClient, projectId: string, id: string): Promise<AgentRunRow> {
    return this.lockStatus(sql, projectId, id, "running")
  }

  private async lockStatus(
    sql: SQLClient,
    projectId: string,
    id: string,
    status: AgentRunRecord["status"]
  ): Promise<AgentRunRow> {
    const [row] = await sql<AgentRunRow[]>`
      SELECT * FROM agent_runs
      WHERE project_id = ${projectId} AND id = ${id}
      FOR UPDATE
    `

    if (!row) {
      throw new AgentStorageError(
        "run_not_found",
        `[SixbPg] Agent run '${id}' not found for project '${projectId}'.`
      )
    }

    if (row.status !== status) {
      throw new AgentStorageError(
        "invalid_state",
        `[SixbPg] Agent run '${id}' is not ${status} (status '${row.status}').`
      )
    }

    return row
  }

  /** A turn releases its conversation, a child run its own thread. */
  private async releaseThread(sql: SQLClient, run: AgentRunRow, completedAt: Date): Promise<void> {
    await sql`
      UPDATE agent_threads SET active_run_id = ${null}, updated_at = ${completedAt}
      WHERE project_id = ${run.project_id} AND id = ${run.thread_id} AND active_run_id = ${run.id}
    `
  }
}

/**
 * Whether a list reads few runs, whatever the project's history: one conversation's, or those that
 * have not ended, which `idx_agent_runs_project_status_started` finds. Workers look for the next
 * turn with the latter.
 */
function readsFewRuns(input: ListAgentRunsInput): boolean {
  if (input.threadId || input.parentRunId) return true

  return input.statuses?.every((status) => status === "queued" || status === "running") ?? false
}

/**
 * The child's thread: its first run creates it, owned by the conversation's owner; a later run
 * takes it while it is idle. Either way the run is its active run. Locked after the parent run, in
 * the run -> thread order every writer follows.
 */
async function claimChildThread(
  tx: SQLClient,
  input: CreateSubagentRunInput,
  parent: AgentRunRow,
  createdAt: Date
): Promise<void> {
  if (!input.thread.create) {
    const [row] = await tx<AgentThreadRow[]>`
      SELECT * FROM agent_threads
      WHERE project_id = ${input.projectId} AND id = ${input.thread.id}
      FOR UPDATE
    `
    assertSubagentThreadTakesRun(
      row ? rowToThreadRecord(row) : null,
      input,
      parent.thread_id ?? "",
      "SixbPg"
    )
    await tx`
      UPDATE agent_threads
      SET active_run_id = ${input.id}, message_count = message_count + 1,
        message_revision = message_revision + 1, last_message_at = ${createdAt},
        updated_at = ${createdAt}
      WHERE project_id = ${input.projectId} AND id = ${input.thread.id}
    `
    return
  }

  const [conversation] = await tx<AgentThreadRow[]>`
    SELECT * FROM agent_threads WHERE project_id = ${input.projectId} AND id = ${parent.thread_id}
  `
  if (!conversation) {
    throw new AgentStorageError(
      "thread_not_found",
      `[SixbPg] Agent thread '${parent.thread_id}' not found for project '${input.projectId}'.`
    )
  }

  const thread = newSubagentThreadRecord(input, rowToThreadRecord(conversation), createdAt)
  await tx`
    INSERT INTO agent_threads (
      project_id, id, kind, parent_thread_id, parent_run_id, spawn_key, owner_principal_type,
      owner_principal_id, status, active_run_id, last_message_at, message_count,
      message_revision, created_at, updated_at
    ) VALUES (
      ${thread.projectId}, ${thread.id}, ${"subagent"}, ${conversation.id}, ${input.parentRunId},
      ${input.spawnKey}, ${thread.ownerPrincipal.type}, ${thread.ownerPrincipal.id},
      ${thread.status}, ${input.id}, ${createdAt}, ${thread.messageCount}, 1, ${createdAt},
      ${createdAt}
    )
  `
}

/**
 * Cancels the calls still waiting as the run ends, a late one included. A turn then never resumes
 * on the rest; a child leaves its turn's.
 */
async function cancelFinishedRunApprovals(
  tx: SQLClient,
  run: AgentRunRecord,
  completedAt: Date
): Promise<void> {
  await tx`
    UPDATE agent_approvals SET status = 'cancelled'
    WHERE project_id = ${run.projectId} AND status = 'pending'
      AND (run_id = ${run.id} OR caller_run_id = ${run.id})
  `
  if (run.kind !== "conversation") return
  await tx`
    UPDATE agent_approvals SET turn_stopped_at = ${completedAt}
    WHERE project_id = ${run.projectId} AND run_id = ${run.id}
      AND reported_in_message_id IS NULL AND turn_stopped_at IS NULL
  `
}
