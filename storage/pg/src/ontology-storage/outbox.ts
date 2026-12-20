import { storedOutboxEvent } from "@sixb/core/internal/ontology-storage-provider"
import type {
  DeleteOntologyOutboxInput,
  OntologyMaterializationEvent,
  OntologyMaterializationEventDraft,
  OntologyOutboxStorage,
  ReadOntologyOutboxInput,
} from "@sixb/core/storage"
import { type PgRootOperation, toIsoString } from "./shared"

interface PgOutboxRow {
  readonly id: string
  readonly event: unknown
  readonly commit_id: string
  readonly committed_at: Date | string
  readonly correlation_id: string
}

export class PgOntologyOutboxStorage implements OntologyOutboxStorage {
  constructor(private readonly runRootOperation: PgRootOperation) {}

  async read(input: ReadOntologyOutboxInput): Promise<readonly OntologyMaterializationEvent[]> {
    return this.runRootOperation(async (sql) => {
      const rows = await sql<PgOutboxRow[]>`
        SELECT outbox.id, outbox.event, commits.id AS commit_id, commits.committed_at,
          executions.correlation_id
        FROM (
          SELECT * FROM ontology_outbox
          WHERE project_id = ${input.projectId}
          ORDER BY created_at, commit_id, commit_ordinal
          LIMIT ${input.limit}
        ) AS outbox
        JOIN ontology_commits AS commits
          ON commits.project_id = outbox.project_id AND commits.id = outbox.commit_id
        JOIN executions
          ON executions.project_id = commits.project_id AND executions.id = commits.execution_id
        ORDER BY outbox.created_at, outbox.commit_id, outbox.commit_ordinal
      `
      return rows.map((row) =>
        storedOutboxEvent(
          {
            commit: {
              projectId: input.projectId,
              id: row.commit_id,
              committedAt: toIsoString(row.committed_at),
            },
            correlationId: row.correlation_id,
          },
          row.event as OntologyMaterializationEventDraft,
          row.id
        )
      )
    })
  }

  async delete(input: DeleteOntologyOutboxInput): Promise<void> {
    await this.runRootOperation(
      (sql) => sql`
        DELETE FROM ontology_outbox
        WHERE project_id = ${input.projectId} AND id = ANY(${[...input.ids]}::text[])
      `
    )
  }
}
