import {
  assertDeleteAgentMessagesFromSeqInput,
  countsAsThreadMessage,
} from "@sixb/core/internal/agent-run-storage-provider"
import { AGENT_MESSAGE_CONTENT_VERSION } from "@sixb/core/internal/agents"
import {
  type AgentMessageRecord,
  type AgentMessageStore,
  AgentStorageError,
  type AppendAgentMessageInput,
  type DeleteAgentMessagesByRunInput,
  type DeleteAgentMessagesFromSeqInput,
  type ListAgentMessagesInput,
  type ListAgentMessagesResult,
  type ListAgentThreadIdsByArtifactContextInput,
} from "@sixb/core/storage"
import { jsonbText } from "../jsonb"
import type { SQLClient, SqlParameter } from "../pg-client"
import { isUniqueViolation } from "../storage-errors"
import type { PgStoreClient } from "../transactions"
import { readerConversations } from "./readers"
import { type AgentMessageRow, queryAgentList, rowToMessageRecord } from "./rows"
import { runConversationTransaction } from "./transactions"

export class PgAgentMessageStore implements AgentMessageStore {
  constructor(private readonly sql: PgStoreClient) {}

  async append(input: AppendAgentMessageInput): Promise<AgentMessageRecord> {
    const createdAt = input.createdAt ?? new Date()

    try {
      return await runConversationTransaction(this.sql, async (tx) => {
        // Assistant finalization appends and finishes in one outer transaction. Lock its run first
        // so every operation that needs both rows follows the same run -> thread order.
        if (input.runId !== null) {
          const [run] = await tx<{ id: string }[]>`
            SELECT id FROM agent_runs
            WHERE project_id = ${input.projectId} AND id = ${input.runId}
            FOR UPDATE
          `

          if (!run) {
            throw new AgentStorageError(
              "run_not_found",
              `[SixbPg] Agent run '${input.runId}' not found for project '${input.projectId}'.`
            )
          }
        }

        const [thread] = await tx<{ id: string }[]>`
          SELECT id FROM agent_threads
          WHERE project_id = ${input.projectId} AND id = ${input.threadId}
          FOR UPDATE
        `

        if (!thread) {
          throw new AgentStorageError(
            "thread_not_found",
            `[SixbPg] Agent thread '${input.threadId}' not found for project '${input.projectId}'.`
          )
        }

        const [seqRow] = await tx<{ next: number | string }[]>`
          SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM agent_messages
          WHERE project_id = ${input.projectId} AND thread_id = ${input.threadId}
        `

        const [row] = await tx<AgentMessageRow[]>`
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
          ) VALUES (
            ${input.projectId},
            ${input.id},
            ${input.threadId},
            ${input.runId},
            ${input.role},
            ${input.authorPrincipal?.type ?? null},
            ${input.authorPrincipal?.id ?? null},
            ${Number(seqRow.next)},
            ${jsonbText(input.parts)}::text::jsonb,
            ${input.metadata === undefined ? null : JSON.stringify(input.metadata)}::text::jsonb,
            ${AGENT_MESSAGE_CONTENT_VERSION},
            ${createdAt},
            ${input.completedAt ?? null}
          )
          RETURNING *
        `

        await tx`
          UPDATE agent_threads
          SET
            message_count = message_count + ${countsAsThreadMessage(input) ? 1 : 0},
            message_revision = message_revision + 1,
            last_message_at = ${createdAt},
            updated_at = ${createdAt}
          WHERE project_id = ${input.projectId} AND id = ${input.threadId}
        `

        return rowToMessageRecord(row)
      })
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AgentStorageError(
          "duplicate_id",
          `[SixbPg] Agent message '${input.id}' already exists for project '${input.projectId}'.`
        )
      }

      throw error
    }
  }

  async deleteByRunId(input: DeleteAgentMessagesByRunInput): Promise<number> {
    return runConversationTransaction(this.sql, async (tx) => {
      // The run before the thread, the order a spawn takes them in.
      if (input.fence) {
        const [owner] = await tx<{ id: string }[]>`
          SELECT id FROM agent_runs
          WHERE project_id = ${input.projectId} AND id = ${input.fence.runId}
            AND status = 'running' AND execution_token = ${input.fence.executionToken}
          FOR SHARE
        `
        if (!owner) {
          throw new AgentStorageError(
            "execution_lost",
            `[SixbPg] Execution token is no longer current on agent run '${input.fence.runId}'.`
          )
        }
      }
      const [thread] = await tx<{ id: string }[]>`
        SELECT id FROM agent_threads
        WHERE project_id = ${input.projectId} AND id = ${input.threadId}
        FOR UPDATE
      `

      if (!thread) {
        throw new AgentStorageError(
          "thread_not_found",
          `[SixbPg] Agent thread '${input.threadId}' not found for project '${input.projectId}'.`
        )
      }

      const deleted = await tx<DeletedMessageRow[]>`
        DELETE FROM agent_messages
        WHERE project_id = ${input.projectId}
          AND thread_id = ${input.threadId}
          AND run_id = ${input.runId}
        RETURNING id, seq, parts
      `
      if (deleted.length === 0) {
        return 0
      }
      await clampReadsToHead(tx, input)
      await indexFromDeletion(tx, input, deleted)
      // The thread counts only the messages the conversation shows: take back the ones it counted.
      const counted = deleted.filter((row) =>
        countsAsThreadMessage({
          parts: typeof row.parts === "string" ? JSON.parse(row.parts) : row.parts,
        })
      ).length

      const updatedAt = new Date()
      await tx`
        UPDATE agent_threads
        SET
          message_count = GREATEST(message_count - ${counted}, 0),
          message_revision = message_revision + 1,
          last_message_at = (
            SELECT created_at FROM agent_messages
            WHERE project_id = ${input.projectId} AND thread_id = ${input.threadId}
            ORDER BY seq DESC
            LIMIT 1
          ),
          updated_at = ${updatedAt}
        WHERE project_id = ${input.projectId} AND id = ${input.threadId}
      `

      return deleted.length
    })
  }

  async deleteFromSeq(input: DeleteAgentMessagesFromSeqInput): Promise<number> {
    assertDeleteAgentMessagesFromSeqInput(input, "SixbPg")

    return runConversationTransaction(this.sql, async (tx) => {
      const [thread] = await tx<{ id: string }[]>`
        SELECT id FROM agent_threads
        WHERE project_id = ${input.projectId} AND id = ${input.threadId}
        FOR UPDATE
      `

      if (!thread) {
        throw new AgentStorageError(
          "thread_not_found",
          `[SixbPg] Agent thread '${input.threadId}' not found for project '${input.projectId}'.`
        )
      }

      const deleted = await tx<DeletedMessageRow[]>`
        DELETE FROM agent_messages
        WHERE project_id = ${input.projectId}
          AND thread_id = ${input.threadId}
          AND seq >= ${input.fromSeq}
        RETURNING id, seq, parts
      `
      if (deleted.length === 0) return 0
      await clampReadsToHead(tx, input)
      await indexFromDeletion(tx, input, deleted)

      const counted = deleted.filter((row) =>
        countsAsThreadMessage({
          parts: typeof row.parts === "string" ? JSON.parse(row.parts) : row.parts,
        })
      ).length

      const updatedAt = new Date()
      await tx`
        UPDATE agent_threads
        SET
          message_count = GREATEST(message_count - ${counted}, 0),
          message_revision = message_revision + 1,
          last_message_at = (
            SELECT created_at FROM agent_messages
            WHERE project_id = ${input.projectId} AND thread_id = ${input.threadId}
            ORDER BY seq DESC
            LIMIT 1
          ),
          updated_at = ${updatedAt}
        WHERE project_id = ${input.projectId} AND id = ${input.threadId}
      `

      return deleted.length
    })
  }

  async getById(params: { projectId: string; id: string }): Promise<AgentMessageRecord | null> {
    const [row] = await this.sql<AgentMessageRow[]>`
      SELECT * FROM agent_messages WHERE project_id = ${params.projectId} AND id = ${params.id}
    `

    return row ? rowToMessageRecord(row) : null
  }

  async list(input: ListAgentMessagesInput): Promise<ListAgentMessagesResult> {
    if (input.roles !== undefined && input.roles.length === 0) {
      return { messages: [], hasMore: false, total: 0 }
    }

    const whereClauses = ["project_id = $1", "thread_id = $2"]
    const params: SqlParameter[] = [input.projectId, input.threadId]
    let index = 3

    if (input.afterSeq !== undefined) {
      whereClauses.push(`seq > $${index++}`)
      params.push(input.afterSeq)
    }

    if (input.roles) {
      const placeholders = input.roles.map(() => `$${index++}`)
      whereClauses.push(`role IN (${placeholders.join(", ")})`)
      params.push(...input.roles)
    }

    const dir = input.order === "desc" ? "DESC" : "ASC"
    const { rows, total, hasMore } = await queryAgentList<AgentMessageRow>({
      sql: this.sql,
      work: "short",
      table: "agent_messages",
      whereClauses,
      params,
      nextIndex: index,
      orderBy: `seq ${dir}`,
      limit: input.limit,
      offset: input.offset,
    })

    return { messages: rows.map(rowToMessageRecord), hasMore, total }
  }

  async listThreadIdsByArtifactContext(
    input: ListAgentThreadIdsByArtifactContextInput
  ): Promise<string[]> {
    // Both terms are idx_agent_messages_artifact_context's, written as it is so the index serves
    // the query: its condition, and the ids of the artifacts a message carries, which it indexes.
    const carries = this.sql`
      message.project_id = ${input.projectId}
      AND message.role = 'user'
      AND message.parts @> '[{"type":"context","context":{"kind":"artifact"}}]'
      AND jsonb_path_query_array(
        message.parts,
        '$[*] ? (@.type == "context" && @.context.kind == "artifact").context.id'
      ) @> ${JSON.stringify([input.artifactId])}::text::jsonb
    `

    if (!input.reader) {
      const rows = await this.sql<{ thread_id: string }[]>`
        SELECT message.thread_id FROM agent_messages AS message
        WHERE ${carries}
        GROUP BY message.thread_id
        ORDER BY message.thread_id COLLATE "C"
      `
      return rows.map((row) => row.thread_id)
    }

    // A reader's: each of their conversations, looked into through its own user messages for the
    // first that carries it. LIMIT keeps it a lookup per conversation, which a join of every
    // message carrying the artifact, all users', would not be.
    const rows = await this.sql<{ thread_id: string }[]>`
      SELECT readable.thread_id
      FROM (${readerConversations(this.sql, input.projectId, input.reader)}) AS readable
      CROSS JOIN LATERAL (
        SELECT 1 FROM agent_messages AS message
        WHERE message.thread_id = readable.thread_id AND ${carries}
        LIMIT 1
      ) AS carried
      ORDER BY readable.thread_id COLLATE "C"
    `
    return rows.map((row) => row.thread_id)
  }
}

interface DeletedMessageRow {
  readonly id: string
  readonly seq: number | string
  readonly parts: AgentMessageRecord["parts"] | string
}

/**
 * After a deletion, indexing goes back to the turn that held the first message taken: a retry
 * keeps the turn's opening message, so the cascade leaves its vectors, but its answer went.
 */
async function indexFromDeletion(
  tx: SQLClient,
  input: { readonly projectId: string; readonly threadId: string },
  deleted: readonly DeletedMessageRow[]
): Promise<void> {
  const firstDeleted = Math.min(...deleted.map((row) => Number(row.seq)))
  await tx`
    UPDATE agent_thread_index_state
    SET stale_from_seq = LEAST(COALESCE(stale_from_seq, ${firstDeleted}), ${firstDeleted})
    WHERE project_id = ${input.projectId} AND thread_id = ${input.threadId}
  `
}

/**
 * Bring every place past the thread's newest message back to it, after a deletion. The next
 * message takes the number after the newest, so a place left past it would cover what a retry or
 * an edit writes next. Messages up to the newest kept their numbers and stay read.
 */
async function clampReadsToHead(
  tx: SQLClient,
  input: { readonly projectId: string; readonly threadId: string }
): Promise<void> {
  await tx`
    UPDATE agent_thread_reads
    SET through_seq = head.seq
    FROM (
      SELECT COALESCE(MAX(seq), 0) AS seq FROM agent_messages
      WHERE project_id = ${input.projectId} AND thread_id = ${input.threadId}
    ) AS head
    WHERE agent_thread_reads.project_id = ${input.projectId}
      AND agent_thread_reads.thread_id = ${input.threadId}
      AND agent_thread_reads.through_seq > head.seq
  `
}
