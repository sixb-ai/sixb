import type { Database } from "bun:sqlite"
import {
  DurableFileUploadSessions,
  type FileUploadSessionPersistence,
  type FileUploadSessionPersistenceBackend,
  fileUploadSessionReapAt,
  parseFileUploadSessionRow,
} from "@sixb/core/internal/file-upload-session-storage-provider"
import type {
  CountRunUploadInput,
  FileUploadSession,
  ListAbandonedFileUploadSessionsInput,
} from "@sixb/core/storage"
import { isUniqueConstraintError } from "./storage-errors"
import { runImmediateTransactionAsync, type SqliteStoreConnection } from "./transactions"

export class SqliteFileUploadSessionStorage extends DurableFileUploadSessions {
  constructor(connection: SqliteStoreConnection) {
    super(new SqliteFileUploadSessionBackend(connection.db))
  }
}

class SqliteFileUploadSessionBackend implements FileUploadSessionPersistenceBackend {
  private readonly persistence: FileUploadSessionPersistence

  constructor(private readonly db: Database) {
    this.persistence = new SqliteFileUploadSessionPersistence(db)
  }

  read<T>(run: (persistence: FileUploadSessionPersistence) => Promise<T>): Promise<T> {
    return run(this.persistence)
  }

  transaction<T>(run: (persistence: FileUploadSessionPersistence) => Promise<T>): Promise<T> {
    return runImmediateTransactionAsync(this.db, () => run(this.persistence))
  }
}

class SqliteFileUploadSessionPersistence implements FileUploadSessionPersistence {
  constructor(private readonly db: Database) {}

  async now(): Promise<Date> {
    const row = this.db.query("SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS now").get() as {
      readonly now: string
    }
    return new Date(row.now)
  }

  async insert(session: FileUploadSession): Promise<boolean> {
    try {
      this.db
        .query(
          `INSERT INTO file_upload_sessions (
            id, project_id, owner_principal_type, owner_principal_id, strategy, status, file_name,
            media_type, logical_path, expected_size_bytes, expected_digest, provider_upload, signed_parts, file_ref,
            created_at, expires_at, completed_at, aborted_at, reap_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          session.id,
          session.projectId,
          session.principal.type,
          session.principal.id,
          session.strategy,
          session.status,
          session.fileName ?? null,
          session.mediaType ?? null,
          session.logicalPath ?? null,
          session.expectedSizeBytes ?? null,
          session.expectedDigest ?? null,
          ...mutableColumns(session)
        )
      return true
    } catch (error) {
      if (isUniqueConstraintError(error)) return false
      throw error
    }
  }

  async get(uploadId: string): Promise<FileUploadSession | null> {
    const row = this.db.query(`${SELECT_SESSION} WHERE id = ?`).get(uploadId)
    return row ? parseFileUploadSessionRow(row as Record<string, unknown>) : null
  }

  async update(session: FileUploadSession): Promise<void> {
    this.db
      .query(
        `UPDATE file_upload_sessions
         SET status = ?, provider_upload = ?, signed_parts = ?, file_ref = ?, created_at = ?,
             expires_at = ?, completed_at = ?, aborted_at = ?, reap_at = ?
         WHERE id = ?`
      )
      .run(session.status, ...mutableColumns(session), session.id)
  }

  async listAbandoned(
    input: ListAbandonedFileUploadSessionsInput
  ): Promise<readonly FileUploadSession[]> {
    const rows = this.db
      .query(
        `${SELECT_SESSION}
         WHERE project_id = ? AND status = 'pending' AND provider_upload IS NOT NULL
           AND expires_at <= ?
         ORDER BY expires_at, id
         LIMIT ?`
      )
      .all(input.projectId, input.now.toISOString(), input.limit)
    return rows.map((row) => parseFileUploadSessionRow(row as Record<string, unknown>))
  }

  async countRunUpload(input: CountRunUploadInput, now: Date): Promise<boolean> {
    const written = this.db
      .query(
        `INSERT INTO agent_run_uploads (project_id, run_id, size_bytes, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (project_id, run_id) DO UPDATE
         SET size_bytes = size_bytes + excluded.size_bytes, updated_at = excluded.updated_at
         WHERE size_bytes + excluded.size_bytes <= ?`
      )
      .run(input.projectId, input.runId, input.sizeBytes, now.toISOString(), input.maxBytes)
    return written.changes === 1
  }

  async deleteRunCounts(until: Date): Promise<void> {
    this.db.query("DELETE FROM agent_run_uploads WHERE updated_at <= ?").run(until.toISOString())
  }

  async deleteReapable(now: Date): Promise<number> {
    return this.db
      .query("DELETE FROM file_upload_sessions WHERE reap_at IS NOT NULL AND reap_at <= ?")
      .run(now.toISOString()).changes
  }
}

const SELECT_SESSION = `
  SELECT id, project_id AS projectId, owner_principal_type AS ownerPrincipalType,
    owner_principal_id AS ownerPrincipalId, strategy, status,
    file_name AS fileName, media_type AS mediaType, logical_path AS logicalPath,
    expected_size_bytes AS expectedSizeBytes, expected_digest AS expectedDigest,
    provider_upload AS providerUpload, signed_parts AS signedParts, file_ref AS fileRef,
    created_at AS createdAt, expires_at AS expiresAt, completed_at AS completedAt,
    aborted_at AS abortedAt
  FROM file_upload_sessions`

/** Columns a transition may change, in insert/update order after `expected_digest`/`status`. */
function mutableColumns(session: FileUploadSession) {
  return [
    session.providerUpload === undefined ? null : JSON.stringify(session.providerUpload),
    JSON.stringify(session.signedParts),
    session.fileRef === undefined ? null : JSON.stringify(session.fileRef),
    session.createdAt.toISOString(),
    session.expiresAt.toISOString(),
    session.completedAt?.toISOString() ?? null,
    session.abortedAt?.toISOString() ?? null,
    fileUploadSessionReapAt(session)?.toISOString() ?? null,
  ] as const
}
