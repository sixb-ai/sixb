import type { Database } from "bun:sqlite"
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
import type { SqliteValue } from "../run-list-query"
import { isUniqueConstraintError } from "../storage-errors"
import { READER_CONVERSATIONS } from "./readers"
import { type AgentMessageRow, queryAgentList, rowToMessageRecord } from "./rows"

interface DeletedMessageRow {
  readonly seq: number
  readonly parts: string
}

export class SqliteAgentMessageStore implements AgentMessageStore {
  constructor(private readonly db: Database) {}

  async append(input: AppendAgentMessageInput): Promise<AgentMessageRecord> {
    const createdAt = input.createdAt ?? new Date()

    return this.db.transaction(() => {
      const thread = this.db
        .query("SELECT 1 AS present FROM agent_threads WHERE project_id = ? AND id = ?")
        .get(input.projectId, input.threadId) as { present: number } | null

      if (!thread) {
        throw new AgentStorageError(
          "thread_not_found",
          `[SixbSqlite] Agent thread '${input.threadId}' not found for project '${input.projectId}'.`
        )
      }

      if (input.runId !== null) {
        const run = this.db
          .query("SELECT 1 AS present FROM agent_runs WHERE project_id = ? AND id = ?")
          .get(input.projectId, input.runId) as { present: number } | null

        if (!run) {
          throw new AgentStorageError(
            "run_not_found",
            `[SixbSqlite] Agent run '${input.runId}' not found for project '${input.projectId}'.`
          )
        }
      }

      const seqRow = this.db
        .query(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM agent_messages WHERE project_id = ? AND thread_id = ?"
        )
        .get(input.projectId, input.threadId) as { next: number }

      try {
        this.db
          .query(
            `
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
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `
          )
          .run(
            input.projectId,
            input.id,
            input.threadId,
            input.runId,
            input.role,
            input.authorPrincipal?.type ?? null,
            input.authorPrincipal?.id ?? null,
            seqRow.next,
            JSON.stringify(input.parts),
            input.metadata === undefined ? null : JSON.stringify(input.metadata),
            AGENT_MESSAGE_CONTENT_VERSION,
            createdAt.toISOString(),
            input.completedAt ? input.completedAt.toISOString() : null
          )
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          throw new AgentStorageError(
            "duplicate_id",
            `[SixbSqlite] Agent message '${input.id}' already exists for project '${input.projectId}'.`
          )
        }

        throw error
      }

      this.db
        .query(
          `
          UPDATE agent_threads
          SET message_count = message_count + ?, message_revision = message_revision + 1,
            last_message_at = ?, updated_at = ?
          WHERE project_id = ? AND id = ?
        `
        )
        .run(
          countsAsThreadMessage(input) ? 1 : 0,
          createdAt.toISOString(),
          createdAt.toISOString(),
          input.projectId,
          input.threadId
        )

      return this.requireMessage(input.projectId, input.id)
    })()
  }

  async deleteByRunId(input: DeleteAgentMessagesByRunInput): Promise<number> {
    return this.db.transaction(() => {
      if (input.fence) {
        const owner = this.db
          .query(
            "SELECT 1 AS present FROM agent_runs WHERE project_id = ? AND id = ? AND status = 'running' AND execution_token = ?"
          )
          .get(input.projectId, input.fence.runId, input.fence.executionToken)
        if (!owner) {
          throw new AgentStorageError(
            "execution_lost",
            `[SixbSqlite] Execution token is no longer current on agent run '${input.fence.runId}'.`
          )
        }
      }
      const thread = this.db
        .query("SELECT 1 AS present FROM agent_threads WHERE project_id = ? AND id = ?")
        .get(input.projectId, input.threadId) as { present: number } | null

      if (!thread) {
        throw new AgentStorageError(
          "thread_not_found",
          `[SixbSqlite] Agent thread '${input.threadId}' not found for project '${input.projectId}'.`
        )
      }

      const deleted = this.db
        .query(
          "DELETE FROM agent_messages WHERE project_id = ? AND thread_id = ? AND run_id = ? RETURNING seq, parts"
        )
        .all(input.projectId, input.threadId, input.runId) as DeletedMessageRow[]
      if (deleted.length === 0) {
        return 0
      }
      this.clampReadsToHead(input.projectId, input.threadId)
      this.indexFromDeletion(input.projectId, input.threadId, deleted)
      // The thread counts only the messages the conversation shows: take back the ones it counted.
      const counted = deleted.filter((row) =>
        countsAsThreadMessage({ parts: JSON.parse(row.parts) })
      ).length

      const updatedAt = new Date().toISOString()
      this.db
        .query(
          `
          UPDATE agent_threads
          SET
            message_count = MAX(message_count - ?, 0),
            message_revision = message_revision + 1,
            last_message_at = (
              SELECT created_at FROM agent_messages
              WHERE project_id = ? AND thread_id = ?
              ORDER BY seq DESC
              LIMIT 1
            ),
            updated_at = ?
          WHERE project_id = ? AND id = ?
        `
        )
        .run(counted, input.projectId, input.threadId, updatedAt, input.projectId, input.threadId)

      return deleted.length
    })()
  }

  async deleteFromSeq(input: DeleteAgentMessagesFromSeqInput): Promise<number> {
    assertDeleteAgentMessagesFromSeqInput(input, "SixbSqlite")

    return this.db.transaction(() => {
      const thread = this.db
        .query("SELECT 1 AS present FROM agent_threads WHERE project_id = ? AND id = ?")
        .get(input.projectId, input.threadId) as { present: number } | null

      if (!thread) {
        throw new AgentStorageError(
          "thread_not_found",
          `[SixbSqlite] Agent thread '${input.threadId}' not found for project '${input.projectId}'.`
        )
      }

      const deleted = this.db
        .query(
          "DELETE FROM agent_messages WHERE project_id = ? AND thread_id = ? AND seq >= ? RETURNING seq, parts"
        )
        .all(input.projectId, input.threadId, input.fromSeq) as DeletedMessageRow[]
      if (deleted.length === 0) return 0
      this.clampReadsToHead(input.projectId, input.threadId)
      this.indexFromDeletion(input.projectId, input.threadId, deleted)

      const counted = deleted.filter((row) =>
        countsAsThreadMessage({ parts: JSON.parse(row.parts) })
      ).length

      const updatedAt = new Date().toISOString()
      this.db
        .query(
          `
          UPDATE agent_threads
          SET
            message_count = MAX(message_count - ?, 0),
            message_revision = message_revision + 1,
            last_message_at = (
              SELECT created_at FROM agent_messages
              WHERE project_id = ? AND thread_id = ?
              ORDER BY seq DESC
              LIMIT 1
            ),
            updated_at = ?
          WHERE project_id = ? AND id = ?
        `
        )
        .run(counted, input.projectId, input.threadId, updatedAt, input.projectId, input.threadId)

      return deleted.length
    })()
  }

  /**
   * After a deletion, indexing goes back to the turn that held the first message taken: a retry
   * keeps the turn's opening message, so the cascade leaves its vectors, but its answer went.
   */
  private indexFromDeletion(
    projectId: string,
    threadId: string,
    deleted: readonly DeletedMessageRow[]
  ): void {
    const firstDeleted = Math.min(...deleted.map((row) => row.seq))
    this.db
      .query(
        `
        UPDATE agent_thread_index_state
        SET stale_from_seq = MIN(COALESCE(stale_from_seq, ?1), ?1)
        WHERE project_id = ?2 AND thread_id = ?3
      `
      )
      .run(firstDeleted, projectId, threadId)
  }

  /**
   * Bring every place past the thread's newest message back to it, after a deletion. The next
   * message takes the number after the newest, so a place left past it would cover what a retry
   * or an edit writes next. Messages up to the newest kept their numbers and stay read.
   */
  private clampReadsToHead(projectId: string, threadId: string): void {
    this.db
      .query(
        `
        UPDATE agent_thread_reads
        SET through_seq = (
          SELECT COALESCE(MAX(seq), 0) FROM agent_messages
          WHERE project_id = ?1 AND thread_id = ?2
        )
        WHERE project_id = ?1 AND thread_id = ?2
          AND through_seq > (
            SELECT COALESCE(MAX(seq), 0) FROM agent_messages
            WHERE project_id = ?1 AND thread_id = ?2
          )
      `
      )
      .run(projectId, threadId)
  }

  async getById(params: { projectId: string; id: string }): Promise<AgentMessageRecord | null> {
    const row = this.db
      .query("SELECT * FROM agent_messages WHERE project_id = ? AND id = ?")
      .get(params.projectId, params.id) as AgentMessageRow | null

    return row ? rowToMessageRecord(row) : null
  }

  async list(input: ListAgentMessagesInput): Promise<ListAgentMessagesResult> {
    if (input.roles !== undefined && input.roles.length === 0) {
      return { messages: [], hasMore: false, total: 0 }
    }

    const whereClauses = ["project_id = ?", "thread_id = ?"]
    const args: SqliteValue[] = [input.projectId, input.threadId]

    if (input.afterSeq !== undefined) {
      whereClauses.push("seq > ?")
      args.push(input.afterSeq)
    }

    if (input.roles) {
      whereClauses.push(`role IN (${input.roles.map(() => "?").join(", ")})`)
      args.push(...input.roles)
    }

    const dir = input.order === "desc" ? "DESC" : "ASC"
    const { rows, total, hasMore } = queryAgentList<AgentMessageRow>({
      db: this.db,
      table: "agent_messages",
      whereClauses,
      args,
      orderBy: `seq ${dir}`,
      limit: input.limit,
      offset: input.offset,
    })

    return { messages: rows.map(rowToMessageRecord), hasMore, total }
  }

  async listThreadIdsByArtifactContext(
    input: ListAgentThreadIdsByArtifactContextInput
  ): Promise<string[]> {
    // The first `instr` term is idx_agent_messages_artifact_context's own condition, written as it
    // is so the index serves the query: it narrows the scan to the messages that carry an artifact.
    // The second skips, unparsed, those that never name this one; json_each then reads the rest.
    const carries = `
      message.project_id = ?1
      AND message.role = 'user'
      AND instr(message.parts, '"kind":"artifact"') > 0
      AND instr(message.parts, json_quote(?2)) > 0
      AND EXISTS (
        SELECT 1 FROM json_each(message.parts) AS part
        WHERE json_extract(part.value, '$.type') = 'context'
          AND json_extract(part.value, '$.context.kind') = 'artifact'
          AND json_extract(part.value, '$.context.id') = ?2
      )
    `

    if (!input.reader) {
      const rows = this.db
        .query(
          `
          SELECT DISTINCT message.thread_id FROM agent_messages AS message
          WHERE ${carries}
          ORDER BY message.thread_id
        `
        )
        .all(input.projectId, input.artifactId) as { thread_id: string }[]
      return rows.map((row) => row.thread_id)
    }

    // A reader's: their conversations first, each looked into through the same index.
    const rows = this.db
      .query(
        `
        SELECT readable.thread_id FROM (${READER_CONVERSATIONS}) AS readable
        WHERE EXISTS (
          SELECT 1 FROM agent_messages AS message
          WHERE message.thread_id = readable.thread_id AND ${carries}
        )
        ORDER BY readable.thread_id
      `
      )
      .all(input.projectId, input.artifactId, input.reader.type, input.reader.id) as {
      thread_id: string
    }[]
    return rows.map((row) => row.thread_id)
  }

  private requireMessage(projectId: string, id: string): AgentMessageRecord {
    const row = this.db
      .query("SELECT * FROM agent_messages WHERE project_id = ? AND id = ?")
      .get(projectId, id) as AgentMessageRow | null

    if (!row) {
      throw new AgentStorageError(
        "invalid_state",
        `[SixbSqlite] Failed to load agent message '${id}' for project '${projectId}'.`
      )
    }

    return rowToMessageRecord(row)
  }
}
