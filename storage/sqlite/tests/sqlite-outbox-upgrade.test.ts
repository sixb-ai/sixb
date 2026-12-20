import { Database } from "bun:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runOutboxUpgradeContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"
import { sqliteStoragePath } from "../src/migrations"

let directory = ""

runOutboxUpgradeContractSuite({
  name: "SqliteStorage",
  createStorage: async () => {
    directory = await mkdtemp(join(tmpdir(), "sixb-outbox-"))
    const storage = new SqliteStorage({ path: directory })
    for (const migrator of storage.migrators) await migrator.migrate()
    return storage
  },
  close: async (storage) => {
    if (storage instanceof SqliteStorage) storage.close()
    await rm(directory, { recursive: true, force: true })
  },
  insert: async (_storage, rows) => {
    const db = new Database(sqliteStoragePath(directory))
    try {
      db.run(`INSERT OR IGNORE INTO executions (
        project_id, id, executor_kind, executor_id, source_kind, source_id, correlation_id,
        authority_kind, created_at
      ) VALUES (
        'outbox-upgrade', 'execution', 'request', 'request', 'http', 'request', 'correlation',
        'disabled', '2026-09-19'
      )`)
      db.run(`INSERT OR IGNORE INTO ontology_commits (
        project_id, id, idempotency_key, request_hash, execution_id, origin_kind, origin,
        ontology_revision, intent, result, committed_at
      ) VALUES (
        'outbox-upgrade', 'commit', 'runtime:commit', 'hash', 'execution', 'runtime',
        json('{"kind":"runtime","requestId":"request"}'), 'revision', json('{}'), json('{}'),
        '2026-09-19T00:00:00.000Z'
      )`)
      const insert = db.query(`INSERT INTO ontology_outbox (
        project_id, id, commit_id, commit_ordinal, event, available_at, created_at, published_at
      ) VALUES ('outbox-upgrade', ?, 'commit', ?, ?, '2026-09-19', '2026-09-19', ?)`)
      db.transaction(() => {
        for (const row of rows) {
          insert.run(row.id, row.commitOrdinal, JSON.stringify(row.event), row.publishedAt ?? null)
        }
      })()
    } finally {
      db.close()
    }
  },
})
