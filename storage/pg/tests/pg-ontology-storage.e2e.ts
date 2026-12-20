import {
  runMaterializationFailureContractSuite,
  runMaterializerStorageContractSuite,
  runOntologyStorageContractSuite,
  takeTestProjectionRun,
} from "@sixb/core/testing"
import postgres from "postgres"
import type { PostgresStorage } from "../src"
import { quoteIdent } from "../src/migrations"
import { createTestStorage, disposeTestStorage, type TestStorage, waitForLockWait } from "./helpers"

runOntologyStorageContractSuite("PostgreSQL ontology storage contract", {
  createStorage: async () => (await createTestStorage()).storage,
  cleanup: disposeTestStorage,
})

const created = new WeakMap<PostgresStorage, TestStorage>()

async function createSchemaStorage(): Promise<PostgresStorage> {
  const test = await createTestStorage()
  created.set(test.storage, test)
  return test.storage
}

runMaterializerStorageContractSuite("PostgreSQL materializer storage contract", {
  createStorage: createSchemaStorage,
  cleanup: disposeTestStorage,
  waitForLockWait: (storage, competing) =>
    waitForLockWait(created.get(storage)!.connectionString, competing),
  restoreFromClusterAhead(storage) {
    // A billion transactions ahead of this cluster, for commits and plans alike.
    return withDatabase(storage, async (sql, schema) => {
      await sql.unsafe(`
        UPDATE ${schema}.ontology_commits
        SET xact_id = (xact_id::text::numeric + 1000000000)::text::xid8;
        UPDATE ${schema}.ontology_replacement_plans
        SET watermark = (
          (pg_snapshot_xmax(pg_current_snapshot())::text::numeric + 1000000000)::text || ':' ||
          (pg_snapshot_xmax(pg_current_snapshot())::text::numeric + 1000000000)::text || ':'
        )::pg_snapshot;
      `)
    })
  },
  countCommitTouches(storage) {
    return withDatabase(storage, async (sql, schema) => {
      const [row] = await sql.unsafe(
        `SELECT COUNT(*)::int AS count FROM ${schema}.ontology_commit_touches`
      )
      return row!.count as number
    })
  },
  losePlanTouchesToPurge(storage) {
    // A purge that does not see the plan yet takes every touch up to its own snapshot.
    return withDatabase(storage, async (sql, schema) => {
      await sql.unsafe(`
        INSERT INTO ${schema}.ontology_commit_touch_horizons (project_id, xact_id)
        SELECT DISTINCT project_id, pg_snapshot_xmin(pg_current_snapshot())
        FROM ${schema}.ontology_commit_touches
        ON CONFLICT (project_id) DO UPDATE SET xact_id = EXCLUDED.xact_id;
        DELETE FROM ${schema}.ontology_commit_touches;
      `)
    })
  },
  claimBesideRunning(storage, run) {
    // The projection's running runs hide their lease meanwhile, as runs an older version started
    // have none, so none holds the projection.
    return withDatabase(storage, async (sql, schema) => {
      const hidden = await sql.unsafe<{ id: string; lease: Date }[]>(
        `SELECT s.id, s.execution_lease_expires_at AS lease FROM ${schema}.projection_runs s
         JOIN ${schema}.projection_runs r
           ON r.project_id = s.project_id AND r.projection_id = s.projection_id
         WHERE r.project_id = $1 AND r.id = $2 AND s.status = 'running'
           AND s.execution_lease_expires_at IS NOT NULL`,
        [run.projectId, run.id]
      )
      const setLease = (id: string, lease: Date | null) =>
        sql.unsafe(
          `UPDATE ${schema}.projection_runs SET execution_lease_expires_at = $1
           WHERE project_id = $2 AND id = $3`,
          [lease, run.projectId, id]
        )
      for (const { id } of hidden) await setLease(id, null)

      try {
        return await takeTestProjectionRun(storage.projectionRuns, run)
      } finally {
        for (const { id, lease } of hidden) await setLease(id, lease)
      }
    })
  },
})

runMaterializationFailureContractSuite("PostgreSQL materialization failure contract", {
  createStorage: createSchemaStorage,
  cleanup: disposeTestStorage,
  captureState(storage) {
    return withDatabase(storage, async (sql, schema) => ({
      objects: await sql.unsafe(
        `SELECT * FROM ${schema}.objects ORDER BY project_id, object_type_id, primary_id`
      ),
      commits: await sql.unsafe(`SELECT * FROM ${schema}.ontology_commits ORDER BY project_id, id`),
      outbox: await sql.unsafe(`SELECT * FROM ${schema}.ontology_outbox ORDER BY project_id, id`),
    }))
  },
  injectFailure(storage, boundary, failure) {
    const table =
      boundary === "effective.object.upsert"
        ? "objects"
        : boundary === "outbox.insert"
          ? "ontology_outbox"
          : "ontology_commits"
    return withDatabase(storage, async (sql, schema) => {
      await sql.unsafe(`
        CREATE FUNCTION ${schema}.ontology_contract_failure() RETURNS trigger AS $failure$
        BEGIN
          RAISE EXCEPTION '${failure.message.replaceAll("'", "''")}';
        END;
        $failure$ LANGUAGE plpgsql;
        CREATE TRIGGER ontology_contract_failure
          BEFORE INSERT ON ${schema}.${table}
          FOR EACH ROW EXECUTE FUNCTION ${schema}.ontology_contract_failure();
      `)
    })
  },
  clearFailure(storage) {
    return withDatabase(storage, async (sql, schema) => {
      for (const table of ["objects", "ontology_outbox", "ontology_commits"]) {
        await sql.unsafe(`DROP TRIGGER IF EXISTS ontology_contract_failure ON ${schema}.${table}`)
      }
      await sql.unsafe(`DROP FUNCTION IF EXISTS ${schema}.ontology_contract_failure()`)
    })
  },
})

async function withDatabase<T>(
  storage: PostgresStorage,
  run: (sql: postgres.Sql, schema: string) => Promise<T>
): Promise<T> {
  const test = created.get(storage)
  if (!test) throw new Error("[SixbPg] Expected a storage from createSchemaStorage.")
  const sql = postgres(test.connectionString, { max: 1, onnotice: () => undefined })
  try {
    return await run(sql, quoteIdent(test.schemaName))
  } finally {
    await sql.end()
  }
}
