import type { Database } from "bun:sqlite"
import { storedOutboxEvent } from "@sixb/core/internal/ontology-storage-provider"
import type {
  DeleteOntologyOutboxInput,
  OntologyMaterializationEvent,
  OntologyMaterializationEventDraft,
  OntologyOutboxStorage,
  ReadOntologyOutboxInput,
} from "@sixb/core/storage"
import { parseJson, type SqliteRootOperation } from "./shared"

interface SqliteOutboxRow {
  readonly id: string
  readonly event: string
  readonly commit_id: string
  readonly committed_at: string
  readonly correlation_id: string
}

export class SqliteOntologyOutboxStorage implements OntologyOutboxStorage {
  constructor(
    private readonly db: Database,
    private readonly runRootOperation: SqliteRootOperation
  ) {}

  async read(input: ReadOntologyOutboxInput): Promise<readonly OntologyMaterializationEvent[]> {
    return this.runRootOperation(() => {
      const rows = this.db
        .query(
          `SELECT outbox.id, outbox.event, commits.id AS commit_id, commits.committed_at,
             executions.correlation_id
           FROM (
             SELECT * FROM ontology_outbox
             WHERE project_id = ?
             ORDER BY created_at, commit_id, commit_ordinal
             LIMIT ?
           ) AS outbox
           JOIN ontology_commits AS commits
             ON commits.project_id = outbox.project_id AND commits.id = outbox.commit_id
           JOIN executions
             ON executions.project_id = commits.project_id AND executions.id = commits.execution_id
           ORDER BY outbox.created_at, outbox.commit_id, outbox.commit_ordinal`
        )
        .all(input.projectId, input.limit) as SqliteOutboxRow[]

      return rows.map((row) =>
        storedOutboxEvent(
          {
            commit: {
              projectId: input.projectId,
              id: row.commit_id,
              committedAt: row.committed_at,
            },
            correlationId: row.correlation_id,
          },
          parseJson<OntologyMaterializationEventDraft>(row.event),
          row.id
        )
      )
    })
  }

  async delete(input: DeleteOntologyOutboxInput): Promise<void> {
    await this.runRootOperation(() =>
      this.db
        .query(
          `DELETE FROM ontology_outbox
           WHERE project_id = ? AND id IN (SELECT value FROM json_each(?))`
        )
        .run(input.projectId, JSON.stringify(input.ids))
    )
  }
}
