import { expect, test } from "bun:test"
import {
  decimal,
  defineMigration,
  defineObjectType,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  type MigrationDefinition,
  migrateStorage,
  OntologyRegistry,
  prop,
  SixbHost,
  stringEnum,
} from "@sixb/core"
import type { OntologyMigrationStoreStep } from "@sixb/core/storage"
import { createTestSixb, runOntologyMigrationContractSuite } from "@sixb/core/testing"
import { PostgresStorage } from "../src"
import { objectPartitionName } from "../src/objects/partitions"
import { createPgClient } from "../src/pg-client"
import { createTestStorage, disposeTestStorage, type TestStorage, waitForLockWait } from "./helpers"

const connections = new WeakMap<PostgresStorage, TestStorage>()

async function withClient<T>(
  storage: PostgresStorage,
  run: (sql: ReturnType<typeof createPgClient>) => Promise<T>
): Promise<T> {
  const { connectionString, schemaName } = connections.get(storage)!
  const sql = createPgClient({ connectionString, schemaName, max: 1 })
  try {
    return await run(sql)
  } finally {
    await sql.end()
  }
}

runOntologyMigrationContractSuite("PostgreSQL storage", {
  createStorage: async () => {
    const created = await createTestStorage()
    connections.set(created.storage, created)

    // The suite searches the vectors a rename moved.
    await withClient(
      created.storage,
      (sql) => sql`CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public`
    )
    return created.storage
  },
  cleanup: (storage) => disposeTestStorage(storage),
  waitForLockWait: (storage, competing) =>
    waitForLockWait(connections.get(storage)!.connectionString, competing),
  clearEditTimes: (storage, ref) =>
    withClient(storage, async (sql) => {
      await sql`
        UPDATE ontology_object_overrides SET edited_at = '{}'::jsonb
        WHERE project_id = ${ref.projectId} AND object_type_id = ${ref.objectTypeId}
          AND primary_id = ${ref.primaryId}
      `
    }),
  writeLegacyLinkConflict: async (storage, slot) => {
    await withClient(
      storage,
      (sql) => sql`
        INSERT INTO ontology_link_overrides (project_id, identity_kind, identity_key,
          source_type_id, source_primary_id, link_id, target_type_id, target_primary_id, value,
          last_commit_id, updated_at)
        VALUES (${slot.projectId}, 'slot',
          ${sql.json([slot.sourceTypeId, slot.sourcePrimaryId, slot.linkId])},
          ${slot.sourceTypeId}, ${slot.sourcePrimaryId}, ${slot.linkId}, ${slot.sourceTypeId}, 'x',
          ${sql.json({ kind: "legacy-conflict" })}, 'c', '2026-01-01T00:00:00.000Z')
      `
    )
  },
  readQueryStructures: (storage, objectTypeId) =>
    withClient(storage, async (sql) => {
      const partition = objectPartitionName(objectTypeId)
      const rows = await sql<{ readonly definition: string }[]>`
        SELECT pg_get_indexdef(indexrelid) AS definition FROM pg_index
        WHERE indrelid = to_regclass(${partition})
        UNION ALL
        SELECT pg_get_statisticsobjdef(oid) FROM pg_statistic_ext
        WHERE stxrelid = to_regclass(${partition})
        UNION ALL
        SELECT a.attname || ' ' || pg_get_expr(d.adbin, d.adrelid) FROM pg_attribute AS a
        JOIN pg_attrdef AS d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = to_regclass('objects') AND a.attname LIKE 'sixb_q%'
      `
      return rows.map((row) => row.definition)
    }),
})

const PROJECT = "unique-walk"
const RUN = "migration_walk"

/**
 * Removes `Job.gate` (or applies `step` to it), whose unique values sit in a table another type's
 * values fill, and returns how the derived lane walked them, batch by batch: `pages` or `values`.
 */
async function removeUniqueValues(
  created: TestStorage,
  values: { readonly gate: number; readonly padding: number; readonly batchRows: number },
  /** Run between the first batch and the next. */
  between?: (sql: ReturnType<typeof createPgClient>) => Promise<void>,
  step: OntologyMigrationStoreStep = { kind: "removeProperty", propertyId: "gate" }
): Promise<{ readonly walks: readonly string[]; readonly left: Record<string, number> }> {
  const { storage, connectionString, schemaName } = created
  const sql = createPgClient({ connectionString, schemaName, max: 1 })
  const operation = { type: "ontology.migrate", runId: RUN } as const

  try {
    await sql`
      INSERT INTO object_unique_values (project_id, object_type_id, property_id, value_hash,
        value_key, primary_id)
      SELECT ${PROJECT}, owner.type, owner.property, sha256(convert_to(owner.key, 'UTF8')),
        owner.key, owner.key
      FROM (
        SELECT 'Pad' AS type, 'code' AS property, 'P' || i AS key
        FROM generate_series(1, ${values.padding}) AS i
        UNION ALL
        SELECT 'Job', 'gate', 'G' || i FROM generate_series(1, ${values.gate}) AS i
      ) AS owner
    `
    await sql`
      INSERT INTO object_unique_properties (project_id, object_type_id, property_id, key_kind,
        key_version, prepared_at)
      VALUES (${PROJECT}, 'Job', 'gate', 'string', 1, '2026-04-01T00:00:00.000Z')
    `
    await sql`ANALYZE object_unique_values`
    await storage.executions.create({
      id: `kernel:${RUN}`,
      projectId: PROJECT,
      executor: { type: "kernel", operation },
      requesterGroupIds: [],
      source: { type: "http", requestId: RUN },
      correlationId: RUN,
      authorizationRef: { type: "kernel", operation },
    })

    const shape = { properties: {}, links: {} }
    const run = await storage.transaction((tx) =>
      tx.ontology.migrations!.startRun({
        projectId: PROJECT,
        id: RUN,
        executionId: `kernel:${RUN}`,
        startedAt: "2026-04-01T00:00:00.000Z",
        plan: {
          ontologyRevision: "walk",
          migrations: [{ id: "job-gate", hash: "walk" }],
          types: [
            {
              objectTypeId: "Job",
              fromShape: shape,
              toShape: shape,
              steps: [{ ...step, migrationId: "job-gate" }],
              settles: ["job-gate"],
            },
          ],
        },
        parts: 1,
      })
    )

    // The derived lane alone: the other lanes have nothing to rewrite.
    let lane = run.lanes.find((candidate) => candidate.lane.kind === "derived")!
    const walks: string[] = []
    while (lane.cursor !== null) {
      if (
        lane.cursor.kind === "derived" &&
        lane.cursor.store === "uniqueValues" &&
        lane.cursor.after
      ) {
        walks.push(lane.cursor.after[0]!)
      }
      lane = await storage.ontology.migrations!.applyBatch({
        projectId: PROJECT,
        runId: RUN,
        ordinal: lane.ordinal,
        batches: lane.batches,
        commit: { id: `${RUN}_${lane.batches}` } as never,
        batchRows: values.batchRows,
      })
      if (lane.batches === 1) await between?.(sql)
    }

    const rows = await sql<{ readonly property: string; readonly values: string }[]>`
      SELECT object_type_id || '.' || property_id AS property, count(*) AS values
      FROM object_unique_values WHERE project_id = ${PROJECT}
      GROUP BY 1
    `
    const left = Object.fromEntries(rows.map((row) => [row.property, Number(row.values)]))
    return { walks, left }
  } finally {
    await sql.end()
  }
}

// Removal proof: in `firstUniqueWalk`, always walk by key; the walk is then `values`.
test("PostgreSQL storage walks a large property's unique values by heap page", async () => {
  const created = await createTestStorage()
  try {
    const { walks, left } = await removeUniqueValues(created, {
      gate: 5_000,
      padding: 0,
      batchRows: 1_000,
    })

    expect(new Set(walks)).toEqual(new Set(["pages"]))
    expect(left).toEqual({})
    const prepared = await created.storage.ontology.uniqueValues.listPrepared({
      projectId: PROJECT,
    })
    expect(prepared).toEqual([])
  } finally {
    await disposeTestStorage(created.storage)
  }
}, 30_000)

// Removal proof: in `firstUniqueWalk`, always walk by page; the walk is then `pages`, through
// every page of the padding for five values.
test("PostgreSQL storage walks a small property's unique values by key in a large table", async () => {
  const created = await createTestStorage()
  try {
    const { walks, left } = await removeUniqueValues(created, {
      gate: 5,
      padding: 40_000,
      batchRows: 2,
    })

    expect(new Set(walks)).toEqual(new Set(["values"]))
    expect(left).toEqual({ "Pad.code": 40_000 })
  } finally {
    await disposeTestStorage(created.storage)
  }
}, 30_000)

// Removal proof: in `uniqueValuesByPages`, finish at the last page without `leftAfterPages`; the
// values the rewrite moved below the cursor then stay, about a fifth of them here.
test("PostgreSQL storage finishes by key what a table rewrite moved below the page walk", async () => {
  const created = await createTestStorage()
  try {
    const { walks, left } = await removeUniqueValues(
      created,
      { gate: 5_000, padding: 0, batchRows: 1_000 },
      async (sql) => {
        await sql`VACUUM FULL object_unique_values`
      }
    )

    expect(walks).toContain("pages")
    expect(walks).toContain("values")
    expect(left).toEqual({})
  } finally {
    await disposeTestStorage(created.storage)
  }
}, 30_000)

// Removal proof: in `uniqueValuesByProperty`, delete a moved property's values instead of
// moving them; `gateCode` then holds none.
test("PostgreSQL storage moves a renamed property's unique values by key in a large table", async () => {
  const created = await createTestStorage()
  try {
    const rename = { kind: "renameProperty", from: "gate", to: "gateCode", unique: "move" } as const
    const { walks, left } = await removeUniqueValues(
      created,
      { gate: 5, padding: 40_000, batchRows: 2 },
      undefined,
      rename
    )

    expect(new Set(walks)).toEqual(new Set(["values"]))
    expect(left).toEqual({ "Job.gateCode": 5, "Pad.code": 40_000 })
    const prepared = await created.storage.ontology.uniqueValues.listPrepared({
      projectId: PROJECT,
    })
    expect(prepared.map((property) => property.propertyId)).toEqual(["gateCode"])
  } finally {
    await disposeTestStorage(created.storage)
  }
}, 30_000)

// Removal proof: in `uniqueValuesByPages`, finish at the last page without `leftAfterPages`;
// `gateCode` is then prepared without the values the rewrite moved below the cursor.
test("PostgreSQL storage moves by key what a table rewrite moved below the page walk", async () => {
  const created = await createTestStorage()
  try {
    const rename = { kind: "renameProperty", from: "gate", to: "gateCode", unique: "move" } as const
    const { left } = await removeUniqueValues(
      created,
      { gate: 5_000, padding: 0, batchRows: 1_000 },
      async (sql) => {
        await sql`VACUUM FULL object_unique_values`
      },
      rename
    )

    expect(left).toEqual({ "Job.gateCode": 5_000 })
  } finally {
    await disposeTestStorage(created.storage)
  }
}, 30_000)

// A generic plan, which a prepared statement switches to after five runs, locks every type's
// partition for a statement that names one type as a parameter: a lane migrating `Job` then
// waits on `Crew`'s, and on a branch production counts every one of them against it. The storage
// here plans generically from the first run, so the lane meets the lock at once.
// Removal proof: drop the `SET LOCAL plan_cache_mode` from `withCustomPlans` (migrations.ts):
// the run times out on `Crew`'s partition.
test("PostgreSQL storage migrates a type without locking another type's partition", async () => {
  const created = await createTestStorage()
  const Crew = defineObjectType({
    id: "Crew",
    name: "Crew",
    properties: [prop("id", "string", { primary: true, required: true }), prop("name", "string")],
  })
  const job = (gate: boolean) =>
    defineObjectType({
      id: "Job",
      name: "Job",
      properties: [
        prop("id", "string", { primary: true, required: true }),
        ...(gate ? [prop("gate", "string")] : []),
      ],
    })
  const host = new SixbHost({
    id: PROJECT,
    ontology: [job(true), Crew],
    storage: created.storage,
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    auth: { id: "test", kind: "dev" },
  })
  await migrateStorage(created.storage, {
    projectId: PROJECT,
    ontology: host.definitions.ontology,
    ontologyShapes: "deploy",
  })
  const sixb = createTestSixb(host)
  for (const id of ["j-1", "j-2", "j-3"]) {
    await sixb.objects(job(true)).upsert({ properties: { id, gate: `G-${id}` } })
  }
  await sixb.objects(Crew).upsert({ properties: { id: "c-1", name: "Day shift" } })

  const generic = new PostgresStorage({
    connectionString: `${created.connectionString}?plan_cache_mode=force_generic_plan&lock_timeout=2000`,
    schemaName: created.schemaName,
    max: 4,
  })
  // Another session writes to `Crew` and holds its partition until it ends.
  const other = createPgClient({
    connectionString: created.connectionString,
    schemaName: created.schemaName,
    max: 1,
  })
  const crew = await other.reserve()
  try {
    await crew`BEGIN`
    await crew.unsafe(`LOCK TABLE ${objectPartitionName("Crew")} IN SHARE MODE`)

    const gateless = job(false)
    await migrateStorage(generic, {
      projectId: PROJECT,
      ontology: new OntologyRegistry({ sources: [gateless, Crew] }),
      migrations: [defineMigration("job-gate", gateless).removeProperty("gate")],
      ontologyShapes: "deploy",
    })

    const jobs = await generic.objects.list({ projectId: PROJECT, objectTypeId: "Job" })
    const byId = [...jobs.objects].sort((a, b) => a.primaryId.localeCompare(b.primaryId))
    expect(byId.map((row) => row.properties)).toEqual([{ id: "j-1" }, { id: "j-2" }, { id: "j-3" }])
  } finally {
    await crew`ROLLBACK`
    crew.release()
    await other.end()
    await generic.close()
    await disposeTestStorage(created.storage)
  }
}, 30_000)

// Removal proof: leave `convertProperty` out of `recastProperties`, and the index that casts `rate`
// to a numeric refuses `high`: every batch fails, past the run's point of no return.
test("PostgreSQL storage converts a sorted property to a schema its index can't cast", async () => {
  const created = await createTestStorage()
  const query = { searchable: true, filterable: true, sortable: true } as const
  const job = (rated: boolean) =>
    defineObjectType({
      id: "Job",
      name: "Job",
      properties: [
        prop("id", "string", { primary: true, required: true }),
        prop("rate", rated ? stringEnum(["low", "high"]) : "decimal", { query }),
      ],
    })
  const deploy = (code: ReturnType<typeof job>, migrations: MigrationDefinition[] = []) =>
    migrateStorage(created.storage, {
      projectId: PROJECT,
      ontology: new OntologyRegistry({ sources: [code] }),
      migrations,
      ontologyShapes: "deploy",
    })

  const [priced, rated] = [job(false), job(true)]
  const host = new SixbHost({
    id: PROJECT,
    ontology: [priced],
    storage: created.storage,
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    auth: { id: "test", kind: "dev" },
  })
  try {
    await deploy(priced)
    await createTestSixb(host)
      .objects(priced)
      .upsert({ properties: { id: "j-1", rate: decimal("120") } })

    await deploy(rated, [
      defineMigration("job-rate", rated).convertProperty("rate", ({ value }) =>
        Number(value) > 100 ? "high" : "low"
      ),
    ])
    const jobs = await created.storage.objects.list({ projectId: PROJECT, objectTypeId: "Job" })
    expect(jobs.objects[0]?.properties).toEqual({ id: "j-1", rate: "high" })
  } finally {
    await host.closeBroker()
    await disposeTestStorage(created.storage)
  }
}, 30_000)
