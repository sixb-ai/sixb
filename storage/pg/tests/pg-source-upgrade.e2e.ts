import { afterEach, beforeEach, expect, test } from "bun:test"
import type { PostgresStorage } from "../src"
import { postgresStorageMigrations } from "../src/migrations"
import { createPgClient, type SQL } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

/**
 * A source as the previous release leaves it: each version a run replaced, with the roots that run
 * did not change, the ones it retired and the deletions it recorded; and a run in the middle of
 * the next version, its candidate staged and planned.
 */
const PREVIOUS_SOURCE = `
  INSERT INTO ontology_sources (project_id, source_id, materialization_id, projection_run_id,
    projection_kind, protocol, status, execution_token, dataset_id, dataset_version_id,
    dataset_version_created_at, projection_revision, ownership_hash, ontology_revision, root_count,
    assertion_count, created_at, ready_at, activated_at, terminal_at, last_commit_id, updated_at)
  SELECT 'p', 'devices', 'm-' || version, 'run-' || version, 'object', 'replacement', status,
    CASE WHEN status = 'ready' THEN 'token' END, 'dataset', version, '2026-01-01Z', 'r', 'h', 'o',
    2, 2, '2026-01-01Z', '2026-01-01Z', CASE WHEN status <> 'ready' THEN '2026-01-01Z'::timestamptz
    END, CASE WHEN status = 'superseded' THEN '2026-01-01Z'::timestamptz END,
    CASE WHEN status <> 'ready' THEN 'commit-' || version END, '2026-01-01Z'
  FROM (VALUES ('v1', 'superseded'), ('v2', 'superseded'), ('v3', 'active'), ('v4', 'ready'))
    AS versions(version, status);

  WITH roots AS (
    INSERT INTO ontology_source_roots (
      version_id, project_id, root_key, staging_ordinal, deleted, retired_at
    )
    SELECT versions.version_id, 'p', '["object","Device","' || root.id || '"]', root.ordinal,
      root.deleted, root.retired_at::timestamptz
    FROM (VALUES
      ('v1', 'changed', 0, FALSE, '2026-01-01Z'), ('v1', 'removed', 1, FALSE, '2026-01-01Z'),
      ('v2', 'kept', 0, FALSE, NULL), ('v2', 'changed', 1, FALSE, '2026-01-01Z'),
      ('v3', 'changed', 0, FALSE, NULL), ('v3', 'removed', 1, TRUE, '2026-01-01Z'),
      ('v4', 'kept', 0, FALSE, NULL), ('v4', 'changed', 1, TRUE, NULL)
    ) AS root(version, id, ordinal, deleted, retired_at)
    JOIN ontology_sources AS versions ON versions.dataset_version_id = root.version
    RETURNING id, root_key, deleted
  )
  INSERT INTO ontology_source_rows (root_id, entity_kind, object_type_id, primary_id, payload)
  SELECT id, 'object', 'Device', root_key::jsonb->>2, '{"properties":{}}' FROM roots
  WHERE NOT deleted;

  INSERT INTO ontology_replacement_plans (
    version_id, project_id, commit_id, committed_at, watermark
  ) SELECT version_id, 'p', 'commit-v4', '2026-01-02Z', pg_current_snapshot()
  FROM ontology_sources WHERE status = 'ready';
  INSERT INTO ontology_commit_touches (project_id, entity_kind, identity_key)
  VALUES ('p', 'object', '["Device","kept"]');
`

const source = { projectionId: "devices" }

let storage: PostgresStorage
let sql: SQL

beforeEach(async () => {
  const { steps } = postgresStorageMigrations
  const from = steps.findIndex((step) => step.id === "149-source-applications")
  const created = await createTestStorage({ migrateThrough: from })
  storage = created.storage
  sql = createPgClient({
    connectionString: created.connectionString,
    schemaName: created.schemaName,
    max: 1,
  })

  await sql.unsafe(PREVIOUS_SOURCE)
  for (const step of steps.slice(from)) {
    await step.up({
      exec: async (text: string) => {
        await sql.unsafe(text)
      },
    })
  }
})

afterEach(async () => {
  await sql.end()
  await disposeTestStorage(storage)
})

// Red proofs: read the active version's roots alone in `liveRootPage` and `kept` is lost; leave the
// candidate `ready` in migration 151 and the purge below never takes it; empty
// `ontology_commit_touches` in 151 instead of dropping it, and the old process's write succeeds.
test("an upgraded source holds what its versions held, its run in progress abandoned", async () => {
  expect(await storage.ontology.sources.getActive({ projectId: "p", source })).toMatchObject({
    datasetVersion: { versionId: "v3" },
    lastCommitId: "commit-v3",
    applying: null,
  })
  expect(await liveDevices()).toEqual(["changed", "kept"])

  const left = await sql`SELECT status FROM ontology_sources WHERE dataset_version_id = 'v4'`
  expect([...left]).toEqual([{ status: "abandoned" }])

  // What a process of the previous release does in each of its commits: it fails now.
  const oldCommit = await sql`
    INSERT INTO ontology_commit_touches (project_id, entity_kind, identity_key)
    VALUES ('p', 'object', '["Device","kept"]')
  `.catch((error: unknown) => error)
  expect(String(oldCommit)).toContain('relation "ontology_commit_touches" does not exist')
})

// Red proof: take `ON CONFLICT` out of the insert of `writeRoots`: the deletion the previous
// release recorded for `removed` holds its key in the active version, and the write fails.
test("a run changes a root where it is, and brings back one whose deletion was recorded", async () => {
  await storage.ontology.sources.writeChunk({
    projectId: "p",
    source,
    projectionRunId: "run-v4",
    projectionKind: "object",
    datasetVersion: { datasetId: "dataset", versionId: "v4", createdAt: "2026-01-02T00:00:00Z" },
    projectionRevision: "r",
    ownershipHash: "h",
    ontologyRevision: "o",
    assertionRevision: "a",
    step: { kind: "closes" },
    writes: ["kept", "removed"].map((primaryId) => {
      const root = { kind: "object" as const, ref: { objectTypeId: "Device", primaryId } }
      return { root, assertions: [{ ...root, properties: {} }], assertionsHash: "next" }
    }),
    deletes: [{ kind: "object", ref: { objectTypeId: "Device", primaryId: "changed" } }],
    commitId: "commit-v4",
    committedAt: "2026-01-02T00:00:00.000Z",
  })

  expect(await liveDevices()).toEqual(["kept", "removed"])
  const rows = await sql`
    SELECT rows.primary_id, versions.dataset_version_id AS version
    FROM ontology_source_roots AS roots
    JOIN ontology_sources AS versions USING (version_id)
    JOIN ontology_source_rows AS rows ON rows.root_id = roots.id
    WHERE roots.assertions_hash = 'next' ORDER BY 1`
  expect([...rows]).toEqual([
    { primary_id: "kept", version: "v2" },
    { primary_id: "removed", version: "v4" },
  ])
})

// A worker of the previous release that was not stopped goes on staging candidates after the
// migration. Red proofs: leave `staging` or `ready` out of `unreadRoots`, or out of the versions.
test("the candidates an old worker left after the migration go too", async () => {
  for (const [status, count, readyAt] of [
    ["staging", null, null],
    ["ready", 1, "2026-01-02Z"],
  ] as const) {
    await sql`
      WITH version AS (
        INSERT INTO ontology_sources (project_id, source_id, materialization_id, projection_run_id,
          projection_kind, protocol, status, execution_token, dataset_id, dataset_version_id,
          dataset_version_created_at, projection_revision, ownership_hash, ontology_revision,
          root_count, assertion_count, created_at, ready_at, updated_at)
        SELECT 'p', 'devices', ${`m-${status}`}, ${`run-${status}`}, 'object', 'replacement',
          ${status}, ${status}, 'dataset', ${status}, '2026-01-02Z', 'r', 'h', 'o',
          ${count}::bigint, ${count}::bigint,
          '2026-01-02Z', ${readyAt}::timestamptz, '2026-01-02Z'
        RETURNING version_id
      ), root AS (
        INSERT INTO ontology_source_roots (
          version_id, project_id, root_key, staging_ordinal, deleted
        ) SELECT version_id, 'p', '["object","Device","late"]', 0, FALSE FROM version
        RETURNING id
      )
      INSERT INTO ontology_source_rows (root_id, entity_kind, object_type_id, primary_id, payload)
      SELECT id, 'object', 'Device', 'late', '{"properties":{}}' FROM root`
  }

  while ((await storage.ontology.sources.purgeRetired({ projectId: "p", limit: 100 })) > 0) {
    // Purges a batch at a time.
  }

  const versions = await sql`SELECT dataset_version_id AS version FROM ontology_sources ORDER BY 1`
  expect(versions.map((row) => row.version)).toEqual(["v2", "v3"])
  expect(await liveDevices()).toEqual(["changed", "kept"])
})

// Red proofs: drop a branch of `unreadRoots` and what it finds stays; drop the `NOT EXISTS` on the
// versions and the purge fails on `v2`, which still holds `kept`.
test("what nothing reads goes a batch at a time, and leaves what the source holds", async () => {
  const deleted: number[] = []
  while (deleted.at(-1) !== 0 && deleted.length < 20) {
    deleted.push(await storage.ontology.sources.purgeRetired({ projectId: "p", limit: 4 }))
  }

  // Four rows, six roots and two versions.
  expect(deleted).toEqual([4, 4, 4, 0])
  const versions = await sql`SELECT dataset_version_id AS version FROM ontology_sources ORDER BY 1`
  expect(versions.map((row) => row.version)).toEqual(["v2", "v3"])
  expect(await liveDevices()).toEqual(["changed", "kept"])
})

async function liveDevices(): Promise<readonly string[]> {
  const keys: string[] = []
  for await (const page of storage.ontology.sources.readLiveRoots({
    projectId: "p",
    source,
    pageRows: 10,
  })) {
    keys.push(...page.map((root) => JSON.parse(root.rootKey)[2]))
  }
  return keys.sort()
}
