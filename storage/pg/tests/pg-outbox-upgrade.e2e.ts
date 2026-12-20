import { runOutboxUpgradeContractSuite } from "@sixb/core/testing"
import { PostgresStorage } from "../src"
import { createPgClient, type SQL } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

let sql: SQL

runOutboxUpgradeContractSuite({
  name: "PostgresStorage",
  createStorage: async () => {
    const test = await createTestStorage()
    sql = createPgClient({ ...test, max: 1 })
    return test.storage
  },
  close: async (storage) => {
    await sql.end()
    if (storage instanceof PostgresStorage) await disposeTestStorage(storage)
  },
  insert: async (_storage, rows) => {
    await sql`
      INSERT INTO executions (
        project_id, id, executor_kind, executor_id, source_kind, source_id, correlation_id,
        authority_kind, created_at
      ) VALUES (
        'outbox-upgrade', 'execution', 'request', 'request', 'http', 'request', 'correlation',
        'disabled', '2026-09-19'
      ) ON CONFLICT DO NOTHING
    `
    await sql`
      INSERT INTO ontology_commits (
        project_id, id, idempotency_key, request_hash, execution_id, origin_kind, origin,
        ontology_revision, intent, result, committed_at
      ) VALUES (
        'outbox-upgrade', 'commit', 'runtime:commit', 'hash', 'execution', 'runtime',
        '{"kind":"runtime","requestId":"request"}', 'revision', '{}', '{}', '2026-09-19'
      ) ON CONFLICT DO NOTHING
    `
    await sql`
      INSERT INTO ontology_outbox (
        project_id, id, commit_id, commit_ordinal, event, available_at, created_at, published_at
      )
      SELECT 'outbox-upgrade', row->>'id', 'commit', (row->>'commitOrdinal')::integer,
        row->'event', '2026-09-19', '2026-09-19', (row->>'publishedAt')::timestamptz
      FROM jsonb_array_elements(${JSON.stringify(rows)}::text::jsonb) AS row
    `
  },
})
