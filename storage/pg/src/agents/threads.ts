import {
  assertAgentThreadComputer,
  assertAssignableComputer,
  assertComputerPlace,
  assertConversationThreadRow,
  assertMovableToCloud,
  movesComputerPlace,
  participantsToAdd,
  planAgentThreadFork,
  queuedTurnInCloud,
  queuedTurnOnComputer,
  remapArtifactIds,
  snapshotAgentThreadSandboxParams,
  transitionAgentThreadSandbox,
} from "@sixb/core/internal/agent-run-storage-provider"
import {
  type AddAgentThreadParticipantsInput,
  type AgentContextCheckpointRecord,
  type AgentRunRecord,
  AgentStorageError,
  type AgentThreadParticipantRecord,
  type AgentThreadRecord,
  type AgentThreadSandboxState,
  type AgentThreadStore,
  type AssignAgentThreadComputerInput,
  type CreateAgentThreadInput,
  type ForkAgentThreadInput,
  type ListAgentThreadChildrenInput,
  type ListAgentThreadParticipantsInput,
  type ListAgentThreadsInput,
  type ListAgentThreadsResult,
  type MoveAgentThreadToCloudInput,
  type MoveAgentThreadToCloudResult,
  type RemoveAgentThreadParticipantInput,
  type TransitionAgentThreadSandboxInput,
} from "@sixb/core/storage"
import type { SQLClient, SqlParameter } from "../pg-client"
import { isUniqueViolation, isUniqueViolationOf } from "../storage-errors"
import { type PgStoreClient, runPgTransaction } from "../transactions"
import {
  type AgentContextCheckpointRow,
  type AgentMessageRow,
  type AgentRunRow,
  type AgentThreadParticipantRow,
  type AgentThreadRow,
  queryAgentList,
  rowToContextCheckpointRecord,
  rowToParticipantRecord,
  rowToRunRecord,
  rowToThreadRecord,
} from "./rows"
import { runConversationTransaction } from "./transactions"

export class PgAgentThreadStore implements AgentThreadStore {
  constructor(private readonly sql: PgStoreClient) {}

  async transitionSandbox(
    input: TransitionAgentThreadSandboxInput
  ): Promise<AgentThreadSandboxState> {
    return runConversationTransaction(this.sql, async (tx) => {
      // Same lock order as run finalization: run, then thread.
      const runs =
        input.action === "recreate" || input.action === "restore"
          ? []
          : await tx<AgentRunRow[]>`
        SELECT * FROM agent_runs WHERE project_id = ${input.projectId} AND id = ${input.runId}
        FOR UPDATE
      `
      const [thread] = await tx<AgentThreadRow[]>`
        SELECT * FROM agent_threads WHERE project_id = ${input.projectId} AND id = ${input.id}
        FOR UPDATE
      `
      const state = transitionAgentThreadSandbox(
        thread ? rowToThreadRecord(thread) : null,
        runs[0] ? rowToRunRecord(runs[0]) : null,
        input
      )
      await tx`UPDATE agent_threads SET sandbox_state = ${JSON.stringify(state)}::text::jsonb
        WHERE project_id = ${input.projectId} AND id = ${input.id}`
      return state
    })
  }

  async create(input: CreateAgentThreadInput): Promise<AgentThreadRecord> {
    assertComputerPlace(input.runsOn, input.computer, "SixbPg")
    const sandboxParams =
      input.sandboxParams === undefined
        ? null
        : JSON.stringify(snapshotAgentThreadSandboxParams(input.sandboxParams))
    const createdAt = input.createdAt ?? new Date()
    const updatedAt = input.updatedAt ?? createdAt
    // A cloud thread leaves the column to its default, as it did before the column existed.
    const runsOn =
      input.runsOn === undefined
        ? { column: this.sql``, value: this.sql`` }
        : {
            column: this.sql`runs_on, computer_id, computer_name, computer_folder,`,
            value: this
              .sql`${input.runsOn}, ${input.computer?.id ?? null}, ${input.computer?.name ?? null}, ${input.computer?.folder ?? null},`,
          }

    try {
      const [row] = await this.sql<AgentThreadRow[]>`
        INSERT INTO agent_threads (
          project_id,
          id,
          owner_principal_type,
          owner_principal_id,
          title,
          sandbox_params,
          ${runsOn.column}
          status,
          created_at,
          updated_at
        ) VALUES (
          ${input.projectId},
          ${input.id},
          ${input.ownerPrincipal.type},
          ${input.ownerPrincipal.id},
          ${input.title ?? null},
          ${sandboxParams}::text::jsonb,
          ${runsOn.value}
          ${input.status ?? "active"},
          ${createdAt},
          ${updatedAt}
        )
        RETURNING *
      `

      return rowToThreadRecord(row)
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AgentStorageError(
          "duplicate_id",
          `[SixbPg] Agent thread '${input.id}' already exists for project '${input.projectId}'.`
        )
      }

      throw error
    }
  }

  async fork(input: ForkAgentThreadInput): Promise<AgentThreadRecord> {
    try {
      return await runPgTransaction(this.sql, async (tx) => {
        // A share lock holds back the writes that take the thread for update: an admitted request
        // or a finalized answer lands before the copy or after it, never inside it.
        const [source] = await tx<
          Pick<AgentThreadRow, "id" | "kind" | "active_run_id" | "runs_on" | "moved_at">[]
        >`
          SELECT id, kind, active_run_id, runs_on, moved_at FROM agent_threads
          WHERE project_id = ${input.projectId} AND id = ${input.sourceThreadId}
          FOR SHARE
        `

        if (!source) {
          throw new AgentStorageError(
            "thread_not_found",
            `[SixbPg] Agent thread '${input.sourceThreadId}' not found for project '${input.projectId}'.`
          )
        }
        assertConversationThreadRow(source, "can be forked", "SixbPg")

        const [activeRun] =
          source.active_run_id === null
            ? []
            : await tx<{ trigger_message_id: string | null }[]>`
                SELECT trigger_message_id FROM agent_runs
                WHERE project_id = ${input.projectId} AND id = ${source.active_run_id}
              `

        // Only what the plan needs: the parts are copied by the database, not through here. A
        // message of approval outcomes only is not counted (`countsAsThreadMessage`).
        const messages = await tx<(Pick<AgentMessageRow, "id" | "seq"> & { counted: boolean })[]>`
          SELECT id, seq,
            NOT (
              jsonb_array_length(parts) > 0 AND NOT EXISTS (
                SELECT 1 FROM jsonb_array_elements(parts) AS part
                WHERE part->>'type' <> 'approval-outcome'
              )
            ) AS counted
          FROM agent_messages
          WHERE project_id = ${input.projectId} AND thread_id = ${source.id}
          ORDER BY seq ASC
        `
        const checkpoints = await tx<AgentContextCheckpointRow[]>`
          SELECT * FROM agent_context_checkpoints
          WHERE project_id = ${input.projectId} AND thread_id = ${source.id}
          ORDER BY summarized_through_seq DESC, created_at DESC, id DESC
        `

        const plan = planAgentThreadFork(
          input,
          {
            workspace: { runsOn: source.runs_on, movedAt: source.moved_at },
            ...(activeRun?.trigger_message_id
              ? { triggerMessageId: activeRun.trigger_message_id }
              : {}),
            messages: messages.map((message) => ({
              id: message.id,
              seq: Number(message.seq),
              counted: message.counted,
            })),
            checkpoints: checkpoints.map(rowToContextCheckpointRecord),
          },
          "SixbPg"
        )
        const { thread } = plan

        const [row] = await tx<AgentThreadRow[]>`
          INSERT INTO agent_threads (
            project_id,
            id,
            owner_principal_type,
            owner_principal_id,
            title,
            sandbox_params,
            sandbox_state,
            status,
            last_message_at,
            message_count,
            moved_at,
            created_at,
            updated_at
          ) VALUES (
            ${thread.projectId},
            ${thread.id},
            ${thread.ownerPrincipal.type},
            ${thread.ownerPrincipal.id},
            ${thread.title ?? null},
            ${thread.sandboxParams === undefined ? null : JSON.stringify(thread.sandboxParams)}::text::jsonb,
            ${thread.sandboxState === undefined ? null : JSON.stringify(thread.sandboxState)}::text::jsonb,
            ${thread.status},
            ${thread.lastMessageAt ?? null},
            ${thread.messageCount},
            ${thread.movedAt ?? null},
            ${thread.createdAt},
            ${thread.updatedAt}
          )
          RETURNING *
        `

        // The owner of the copy keeps their place: copied messages keep their seq, so what they
        // had not read in the source is what they have not read here. Only a user reads.
        if (input.ownerPrincipal.type === "user") {
          await tx`
            INSERT INTO agent_thread_reads (
              project_id,
              thread_id,
              principal_type,
              principal_id,
              through_seq,
              read_at
            )
            SELECT
              ${input.projectId},
              ${input.id},
              'user',
              ${input.ownerPrincipal.id},
              LEAST(source.through_seq, ${plan.headSeq}),
              source.read_at
            FROM agent_thread_reads AS source
            WHERE source.project_id = ${input.projectId}
              AND source.thread_id = ${input.sourceThreadId}
              AND source.principal_type = 'user'
              AND source.principal_id = ${input.ownerPrincipal.id}
            ON CONFLICT DO NOTHING
          `
        }

        if (plan.messages.length > 0) {
          await tx`
            INSERT INTO agent_messages (
              project_id,
              id,
              thread_id,
              run_id,
              role,
              author_principal_type,
              author_principal_id,
              seq,
              parts,
              metadata,
              content_version,
              created_at,
              completed_at
            )
            SELECT
              message.project_id,
              copy.id,
              ${thread.id},
              message.run_id,
              message.role,
              message.author_principal_type,
              message.author_principal_id,
              message.seq,
              message.parts,
              message.metadata,
              message.content_version,
              message.created_at,
              message.completed_at
            FROM unnest(
              ${plan.messages.map((copy) => copy.sourceId)}::text[],
              ${plan.messages.map((copy) => copy.id)}::text[]
            ) AS copy(source_id, id)
            JOIN agent_messages AS message
              ON message.project_id = ${input.projectId} AND message.id = copy.source_id
          `
          await remapCopiedParts(
            tx,
            input.projectId,
            plan.messages.map((copy) => copy.id),
            input.artifactCopies
          )
          await copyTurnVectors(tx, input, plan.messages)
        }

        if (plan.checkpoint) {
          await insertCopiedCheckpoint(tx, plan.checkpoint)
        }

        return rowToThreadRecord(row)
      })
    } catch (error) {
      if (isUniqueViolationOf(error, "agent_threads_pkey")) {
        throw new AgentStorageError(
          "duplicate_id",
          `[SixbPg] Agent thread '${input.id}' already exists for project '${input.projectId}'.`
        )
      }

      throw error
    }
  }

  async getById(params: { projectId: string; id: string }): Promise<AgentThreadRecord | null> {
    const [row] = await this.sql<AgentThreadRow[]>`
      SELECT * FROM agent_threads WHERE project_id = ${params.projectId} AND id = ${params.id}
    `

    return row ? rowToThreadRecord(row) : null
  }

  async getByIds(params: {
    readonly projectId: string
    readonly ids: readonly string[]
  }): Promise<readonly AgentThreadRecord[]> {
    const ids = [...new Set(params.ids)]
    if (ids.length === 0) {
      return []
    }

    const rows = await this.sql<AgentThreadRow[]>`
      SELECT *
      FROM agent_threads
      WHERE project_id = ${params.projectId}
        AND id = ANY(${ids}::text[])
    `

    const byId = new Map(rows.map((row) => [row.id, row]))
    return ids.flatMap((id) => {
      const row = byId.get(id)
      return row ? [rowToThreadRecord(row)] : []
    })
  }

  async listChildren(input: ListAgentThreadChildrenInput): Promise<readonly AgentThreadRecord[]> {
    // By `idx_agent_threads_children`, which holds sub-agents' threads only.
    const rows = await this.sql<AgentThreadRow[]>`
      SELECT *
      FROM agent_threads
      WHERE project_id = ${input.projectId}
        AND parent_thread_id = ${input.parentThreadId}
        AND kind = 'subagent'
        ${input.parentRunId === undefined ? this.sql`` : this.sql`AND parent_run_id = ${input.parentRunId}`}
      ORDER BY created_at ASC, id ASC
      LIMIT ${input.limit ?? 100}
      OFFSET ${input.offset ?? 0}
    `
    return rows.map(rowToThreadRecord)
  }

  async list(input: ListAgentThreadsInput): Promise<ListAgentThreadsResult> {
    if (input.statuses !== undefined && input.statuses.length === 0) {
      return { threads: [], hasMore: false, total: 0 }
    }

    // A sub-agent's thread is read through its conversation; the list indexes leave it out too.
    const whereClauses = ["project_id = $1", "kind = 'conversation'"]
    const params: SqlParameter[] = [input.projectId]
    let index = 2

    if (input.statuses) {
      const placeholders = input.statuses.map(() => `$${index++}`)
      whereClauses.push(`status IN (${placeholders.join(", ")})`)
      params.push(...input.statuses)
    }

    if (input.ownerPrincipal) {
      whereClauses.push(`owner_principal_type = $${index++} AND owner_principal_id = $${index++}`)
      params.push(input.ownerPrincipal.type, input.ownerPrincipal.id)
    }

    if (input.participantPrincipal) {
      whereClauses.push(`EXISTS (
        SELECT 1 FROM agent_thread_participants participant
        WHERE participant.project_id = agent_threads.project_id
          AND participant.thread_id = agent_threads.id
          AND participant.principal_type = $${index++}
          AND participant.principal_id = $${index++}
      )`)
      params.push(input.participantPrincipal.type, input.participantPrincipal.id)
    }

    if (input.activeOnComputer) {
      whereClauses.push(
        `computer_id = $${index++} AND computer_folder = $${index++} AND active_run_id IS NOT NULL`
      )
      params.push(input.activeOnComputer.id, input.activeOnComputer.folder)
    }

    const dir = input.order === "asc" ? "ASC" : "DESC"
    const { rows, total, hasMore } = await queryAgentList<AgentThreadRow>({
      sql: this.sql,
      work: "scan",
      table: "agent_threads",
      whereClauses,
      params,
      nextIndex: index,
      orderBy: `COALESCE(last_message_at, created_at) ${dir}, id ${dir}`,
      limit: input.limit,
      offset: input.offset,
    })

    return { threads: rows.map(rowToThreadRecord), hasMore, total }
  }

  async addParticipants(
    input: AddAgentThreadParticipantsInput
  ): Promise<readonly AgentThreadParticipantRecord[]> {
    return runConversationTransaction(this.sql, async (tx) => {
      // Concurrent adds to one thread queue on its row, so the limit counts every participant.
      const [thread] = await tx<Pick<AgentThreadRow, "id" | "kind">[]>`
        SELECT id, kind FROM agent_threads
        WHERE project_id = ${input.projectId} AND id = ${input.threadId}
        FOR UPDATE
      `
      if (!thread) {
        throw new AgentStorageError(
          "thread_not_found",
          `[SixbPg] Agent thread '${input.threadId}' not found for project '${input.projectId}'.`
        )
      }
      assertConversationThreadRow(thread, "has participants", "SixbPg")

      const existing = await selectParticipants(tx, input.projectId, [input.threadId])
      const added = participantsToAdd(input, existing, "SixbPg")
      const addedAt = input.addedAt ?? new Date()

      for (const principal of added) {
        await tx`
          INSERT INTO agent_thread_participants (
            project_id,
            thread_id,
            principal_type,
            principal_id,
            added_at,
            added_by_type,
            added_by_id
          ) VALUES (
            ${input.projectId},
            ${input.threadId},
            ${principal.type},
            ${principal.id},
            ${addedAt},
            ${input.addedBy.type},
            ${input.addedBy.id}
          )
        `
      }

      // Someone who joins starts caught up: what came before is not new to them. A place left
      // from an earlier stay, or written by a mark that raced the removal, does not carry over.
      for (const principal of added) {
        await tx`
          INSERT INTO agent_thread_reads (
            project_id,
            thread_id,
            principal_type,
            principal_id,
            through_seq,
            read_at
          ) VALUES (
            ${input.projectId},
            ${input.threadId},
            ${principal.type},
            ${principal.id},
            (
              SELECT COALESCE(MAX(seq), 0) FROM agent_messages
              WHERE project_id = ${input.projectId} AND thread_id = ${input.threadId}
            ),
            ${addedAt}
          )
          ON CONFLICT (project_id, thread_id, principal_type, principal_id) DO UPDATE SET
            through_seq = EXCLUDED.through_seq,
            read_at = EXCLUDED.read_at
        `
      }

      return added.length === 0
        ? existing
        : selectParticipants(tx, input.projectId, [input.threadId])
    })
  }

  async removeParticipant(input: RemoveAgentThreadParticipantInput): Promise<boolean> {
    return runConversationTransaction(this.sql, async (tx) => {
      const rows = await tx<{ principal_id: string }[]>`
        DELETE FROM agent_thread_participants
        WHERE project_id = ${input.projectId}
          AND thread_id = ${input.threadId}
          AND principal_type = ${input.principal.type}
          AND principal_id = ${input.principal.id}
        RETURNING principal_id
      `

      await tx`
        DELETE FROM agent_thread_reads
        WHERE project_id = ${input.projectId}
          AND thread_id = ${input.threadId}
          AND principal_type = ${input.principal.type}
          AND principal_id = ${input.principal.id}
      `

      return rows.length > 0
    })
  }

  async assignComputer(input: AssignAgentThreadComputerInput): Promise<AgentThreadRecord> {
    assertAgentThreadComputer(input.computer, "SixbPg")
    return runConversationTransaction(this.sql, async (tx) => {
      const { thread, active } = await lockThreadAndActiveRun(tx, input)
      assertAssignableComputer(thread, active, input.computer, input.id, "SixbPg")
      const queued = queuedTurnOnComputer(active, input.computer)
      if (queued) {
        await tx`
          UPDATE agent_runs SET spec = ${JSON.stringify(queued.spec)}::text::jsonb
          WHERE project_id = ${input.projectId} AND id = ${queued.id}
        `
      }
      if (thread.runsOn !== "computer") {
        await tx`
          UPDATE agent_threads
          SET sandbox_state = jsonb_set(sandbox_state, '{status}', '"unavailable"'::jsonb)
          WHERE project_id = ${input.projectId}
            AND parent_thread_id = ${input.id}
            AND sandbox_state->>'status' IN ('new', 'ready')
        `
      }
      const movedAt = movesComputerPlace(thread, input.computer)
        ? (input.movedAt ?? new Date())
        : null
      const [assigned] = await tx<AgentThreadRow[]>`
        UPDATE agent_threads
        SET runs_on = 'computer',
          computer_id = ${input.computer.id},
          computer_name = ${input.computer.name},
          computer_folder = ${input.computer.folder},
          moved_at = COALESCE(${movedAt}::timestamptz, moved_at)
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `
      return rowToThreadRecord(assigned as AgentThreadRow)
    })
  }

  async moveToCloud(input: MoveAgentThreadToCloudInput): Promise<MoveAgentThreadToCloudResult> {
    return runConversationTransaction(this.sql, async (tx) => {
      const { thread, active } = await lockThreadAndActiveRun(tx, input)
      assertMovableToCloud(thread, active, input.id, "SixbPg")

      const queued = queuedTurnInCloud(active)
      if (queued) {
        await tx`
          UPDATE agent_runs SET spec = ${JSON.stringify(queued.spec)}::text::jsonb
          WHERE project_id = ${input.projectId} AND id = ${queued.id}
        `
      }
      const [movedThread] = await tx<AgentThreadRow[]>`
        UPDATE agent_threads
        SET runs_on = NULL, computer_id = NULL, computer_name = NULL, computer_folder = NULL,
          moved_at = ${input.movedAt ?? new Date()}
        WHERE project_id = ${input.projectId} AND id = ${input.id}
        RETURNING *
      `
      return {
        thread: rowToThreadRecord(movedThread as AgentThreadRow),
        ...(queued ? { queued } : {}),
      }
    })
  }

  async listParticipants(
    input: ListAgentThreadParticipantsInput
  ): Promise<readonly AgentThreadParticipantRecord[]> {
    return selectParticipants(this.sql, input.projectId, [...new Set(input.threadIds)])
  }
}

/**
 * Lock a thread that is about to move, with its active turn. Same lock order as run finalization:
 * run, then thread. The thread names the run to lock, so it is read again once both are held, in
 * case its turn changed in between.
 */
async function lockThreadAndActiveRun(
  tx: PgStoreClient,
  input: { readonly projectId: string; readonly id: string }
): Promise<{ readonly thread: AgentThreadRecord | null; readonly active: AgentRunRecord | null }> {
  for (let attempt = 0; ; attempt += 1) {
    const [peek] = await tx<Pick<AgentThreadRow, "active_run_id">[]>`
      SELECT active_run_id FROM agent_threads
      WHERE project_id = ${input.projectId} AND id = ${input.id}
    `
    const runId = peek?.active_run_id ?? null
    const runs = runId
      ? await tx<AgentRunRow[]>`
          SELECT * FROM agent_runs WHERE project_id = ${input.projectId} AND id = ${runId}
          FOR UPDATE
        `
      : []
    const [row] = await tx<AgentThreadRow[]>`
      SELECT * FROM agent_threads WHERE project_id = ${input.projectId} AND id = ${input.id}
      FOR UPDATE
    `
    if ((row?.active_run_id ?? null) === runId) {
      return {
        thread: row ? rowToThreadRecord(row) : null,
        active: runs[0] ? rowToRunRecord(runs[0]) : null,
      }
    }
    if (attempt >= 3) {
      throw new AgentStorageError(
        "invalid_state",
        `[SixbPg] Agent thread '${input.id}' kept changing turns while it moved: try again.`
      )
    }
  }
}

async function selectParticipants(
  sql: PgStoreClient,
  projectId: string,
  threadIds: readonly string[]
): Promise<AgentThreadParticipantRecord[]> {
  if (threadIds.length === 0) {
    return []
  }

  const rows = await sql<AgentThreadParticipantRow[]>`
    SELECT *
    FROM agent_thread_participants
    WHERE project_id = ${projectId}
      AND thread_id = ANY(${[...threadIds]}::text[])
    ORDER BY added_at, principal_id COLLATE "C", thread_id COLLATE "C"
  `

  return rows.map(rowToParticipantRecord)
}

async function insertCopiedCheckpoint(
  tx: SQLClient,
  checkpoint: AgentContextCheckpointRecord
): Promise<void> {
  await tx`
    INSERT INTO agent_context_checkpoints (
      project_id,
      id,
      thread_id,
      created_by_run_id,
      reason,
      summary,
      summary_format_version,
      summarized_through_seq,
      observed_head_seq,
      estimated_input_tokens_before,
      estimated_input_tokens_after,
      summary_model_id,
      created_at
    ) VALUES (
      ${checkpoint.projectId},
      ${checkpoint.id},
      ${checkpoint.threadId},
      ${checkpoint.createdByRunId},
      ${checkpoint.reason},
      ${checkpoint.summary},
      ${checkpoint.summaryFormatVersion},
      ${checkpoint.summarizedThroughSeq},
      ${checkpoint.observedHeadSeq},
      ${checkpoint.estimatedInputTokensBefore},
      ${checkpoint.estimatedInputTokensAfter},
      ${checkpoint.summaryModelId},
      ${checkpoint.createdAt}
    )
  `
}

/** The copied messages name the fork's copies of the source's artifacts. */
async function remapCopiedParts(
  sql: SQLClient,
  projectId: string,
  messageIds: readonly string[],
  copies: Readonly<Record<string, string>> | undefined
): Promise<void> {
  if (!copies || Object.keys(copies).length === 0 || messageIds.length === 0) return

  const rows = await sql<{ id: string; parts: string }[]>`
    SELECT id, parts::text AS parts FROM agent_messages
    WHERE project_id = ${projectId} AND id = ANY(${[...messageIds]}::text[])
  `
  for (const row of rows) {
    const parts = remapArtifactIds(row.parts, copies)
    if (parts === row.parts) continue

    await sql`
      UPDATE agent_messages SET parts = ${parts}::text::jsonb
      WHERE project_id = ${projectId} AND id = ${row.id}
    `
  }
}

/**
 * A fork takes the indexed turns of the messages it copies, opening on the copies. Its index is
 * current when the source's was: no message arrived since, so a turn still running is a retry of
 * one indexed before, which the fork leaves out whole, vectors with it. Otherwise it goes on from
 * where the source's stood.
 */
async function copyTurnVectors(
  tx: SQLClient,
  input: ForkAgentThreadInput,
  copies: readonly { readonly sourceId: string; readonly id: string }[]
): Promise<void> {
  await tx`
    INSERT INTO agent_turn_vectors (
      project_id, thread_id, message_id, chunk, first_seq, last_seq, turn_at, text,
      configuration, embedding, indexed_at
    )
    SELECT vector.project_id, ${input.id}, copy.id, vector.chunk, vector.first_seq,
      vector.last_seq, vector.turn_at, vector.text, vector.configuration, vector.embedding,
      vector.indexed_at
    FROM unnest(
      ${copies.map((copy) => copy.sourceId)}::text[],
      ${copies.map((copy) => copy.id)}::text[]
    ) AS copy(source_id, id)
    JOIN agent_turn_vectors AS vector
      ON vector.project_id = ${input.projectId} AND vector.message_id = copy.source_id
  `

  await tx`
    INSERT INTO agent_thread_index_state (
      project_id, thread_id, configuration, stale_from_seq, indexed_at
    )
    SELECT project_id, ${input.id}, configuration, stale_from_seq, indexed_at
    FROM agent_thread_index_state
    WHERE project_id = ${input.projectId} AND thread_id = ${input.sourceThreadId}
  `

  await tx`
    UPDATE agent_threads AS fork
    SET indexed_revision = fork.message_revision
    FROM agent_threads AS source
    JOIN agent_thread_index_state AS state
      ON state.project_id = source.project_id AND state.thread_id = source.id
    WHERE fork.project_id = ${input.projectId} AND fork.id = ${input.id}
      AND source.project_id = ${input.projectId} AND source.id = ${input.sourceThreadId}
      AND source.indexed_revision = source.message_revision
      AND state.stale_from_seq IS NULL
  `
}
