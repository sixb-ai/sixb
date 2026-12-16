import { runMaterializerStorageContractSuite, takeTestProjectionRun } from "@sixb/core/testing"
import { SqliteStorage } from "../src"
import { getSqliteStorageTestingAdapter } from "../src/testing"

runMaterializerStorageContractSuite("SQLite materializer storage contract", {
  createStorage: () => new SqliteStorage(),
  cleanup: (storage) => storage.close(),
  async countCommitTouches(storage) {
    const row = getSqliteStorageTestingAdapter(storage)
      .db.query("SELECT COUNT(*) AS count FROM ontology_commit_touches")
      .get() as { readonly count: number }
    return row.count
  },
  async claimBesideRunning(storage, run) {
    // The projection's running runs hide their lease meanwhile, as runs an older version started
    // have none, so none holds the projection.
    const { db } = getSqliteStorageTestingAdapter(storage)
    const hidden = db
      .query(
        `SELECT s.id, s.execution_lease_expires_at AS lease FROM projection_runs s
         JOIN projection_runs r ON r.project_id = s.project_id AND r.projection_id = s.projection_id
         WHERE r.project_id = ? AND r.id = ? AND s.status = 'running'
           AND s.execution_lease_expires_at IS NOT NULL`
      )
      .all(run.projectId, run.id) as { readonly id: string; readonly lease: string }[]
    const setLease = db.query(
      "UPDATE projection_runs SET execution_lease_expires_at = ? WHERE project_id = ? AND id = ?"
    )
    for (const { id } of hidden) setLease.run(null, run.projectId, id)

    try {
      return await takeTestProjectionRun(storage.projectionRuns, run)
    } finally {
      for (const { id, lease } of hidden) setLease.run(lease, run.projectId, id)
    }
  },
})
