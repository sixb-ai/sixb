import { expect, test } from "bun:test"
import type { ObjectQuery } from "@sixb/core"
import { verifyVectorSearch } from "../../../packages/core/tests/fixtures/vector-search"
import { PostgresStorage } from "../src"
import { compilePgObjectQuery } from "../src/objects/query-compiler"
import { hasPgVectorIndex, pgVectorIndexName } from "../src/objects/vector-indexes"
import { createPgClient } from "../src/pg-client"
import { createTestStorage, disposeTestStorage, waitForLockWait } from "./helpers"

test("PostgreSQL vector search ranks exactly up to the cutoff and along the profile index past it", async () => {
  // The test's own database, so installing pgvector reaches no other test.
  const created = await createTestStorage()
  const { schemaName, connectionString } = created
  // The searches run under a statement timeout; the bulk seed below does not.
  const storage = new PostgresStorage({
    connectionString,
    schemaName,
    max: 5,
    statementTimeoutMillis: 10000,
  })
  const data = createPgClient({ connectionString, schemaName, max: 1 })
  try {
    await data`CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public`
    await verifyVectorSearch(storage, async () => {
      await data`INSERT INTO objects SELECT project_id,object_type_id,'bulk-' || i, properties,created_at,updated_at,version,last_commit_id
        FROM objects, generate_series(1,10001) AS i WHERE primary_id='c'`
      // Spread over the sphere, as real embeddings are, and a few degrees short of North. A graph
      // index finds nothing through 10,001 identical vectors, nor in a cluster far from all others.
      await data`INSERT INTO object_vectors SELECT v.project_id,v.object_type_id,o.primary_id,profile,configuration,source,source_fingerprint,
          ARRAY[p.x, sqrt(1 - p.x * p.x) * cos(p.phi), sqrt(1 - p.x * p.x) * sin(p.phi)]::real[],
          v.last_commit_id
        FROM object_vectors v JOIN objects o ON o.project_id=v.project_id AND o.object_type_id=v.object_type_id
        CROSS JOIN LATERAL (SELECT
          0.99 - 1.99 * ((hashtext(o.primary_id) & 65535) / 65536.0) AS x,
          2 * pi() * ((hashtext(o.primary_id || '.') & 65535) / 65536.0) AS phi) AS p
        WHERE v.primary_id='c' AND o.primary_id LIKE 'bulk-%'`
    })

    const [stored] = await data<{ configuration: string }[]>`
      SELECT configuration FROM object_vectors WHERE primary_id = 'c'`
    const key = {
      projectId: "vector-search",
      profile: "content",
      configuration: stored!.configuration,
    }
    const search: ObjectQuery = {
      kind: "vector",
      input: { kind: "start", objectTypeId: "SearchProduct" },
      profile: key.profile,
      configuration: key.configuration,
      vector: [1, 0, 0],
      k: 3,
    }

    // A prepared statement settles on a plan made without its parameters, which must still read
    // the partial index. Regression proof: bind the profile and configuration as parameters.
    const indexed = compilePgObjectQuery(key.projectId, search, { vectorSearch: "index" })
    const unknown = indexed.args.map(() => "NULL").join(", ")
    const plan = await data.begin(async (tx) => {
      await tx.unsafe("SET LOCAL plan_cache_mode = force_generic_plan")
      await tx.unsafe(`PREPARE search AS ${indexed.sql}`)
      return tx.unsafe<{ "QUERY PLAN": string }[]>(`EXPLAIN EXECUTE search(${unknown})`)
    })
    expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain("sixb_vector_")

    // A changed model gets its own index and the old one is dropped. Past 4,000 dimensions no
    // index can be built, which preparation reports.
    const preparation = {
      projectId: key.projectId,
      objectTypes: [
        {
          objectTypeId: "SearchProduct",
          properties: [],
          indexes: [],
          links: [],
          vectors: [
            { profile: "content", configuration: "changed", dimensions: 3 },
            { profile: "wide", configuration: "wide", dimensions: 4001 },
          ],
        },
      ],
    }
    const prepared = await storage.prepareObjectQueries(preparation)
    expect(prepared.warnings).toContainEqual(expect.stringContaining("4001 dimensions"))
    expect(await hasPgVectorIndex(data, { ...key, configuration: "changed" })).toBe(true)
    expect(await hasPgVectorIndex(data, key)).toBe(false)

    // Without its index, a search past the cutoff says how to build it instead of scanning.
    const missing = await storage.objects.queryObjects!({
      projectId: key.projectId,
      query: search,
    }).catch((error) => error)
    expect(missing.code).toBe("vector_index_missing")

    // A build the server ended leaves an invalid index behind, which the next preparation
    // rebuilds although it already recorded this plan. Regression proof: skip the drop in
    // createVectorIndex, or return the recorded preparation without lacksPgVectorIndexes → still
    // invalid.
    const changed = { ...key, configuration: "changed" }
    const name = pgVectorIndexName(changed)
    await data.unsafe(
      `UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass('${name}')`
    )
    expect(await hasPgVectorIndex(data, changed)).toBe(false)
    await storage.prepareObjectQueries(preparation)
    expect(await hasPgVectorIndex(data, changed)).toBe(true)

    // A build that fails is a warning, not a failed preparation, and leaves no invalid index for
    // writes to maintain. The next preparation builds it. Regression proof: let the error out of
    // buildVectorIndex → the preparation fails.
    await data.unsafe(`DROP INDEX ${name}`)
    await data`UPDATE object_vectors SET configuration = 'changed', embedding = ARRAY[1, 0, 0, 0]::real[]
      WHERE primary_id = 'c'`
    const failed = await storage.prepareObjectQueries(preparation)
    expect(failed.warnings).toContainEqual(expect.stringContaining("could not be indexed"))
    const [left] = await data<{ name: string | null }[]>`SELECT to_regclass(${name})::text AS name`
    expect(left?.name).toBeNull()
    await data`UPDATE object_vectors SET embedding = ARRAY[1, 0, 0]::real[] WHERE primary_id = 'c'`
    await storage.prepareObjectQueries(preparation)
    expect(await hasPgVectorIndex(data, changed)).toBe(true)

    // A statement timeout set for queries does not cut a build short: here the build waits on a
    // writer's transaction past it. Regression proof: drop `SET statement_timeout = 0` from
    // preparePgVectorIndexes → the build is canceled.
    const timed = new PostgresStorage({
      connectionString,
      schemaName,
      max: 2,
      statementTimeoutMillis: 200,
    })
    try {
      await data.unsafe(`DROP INDEX ${name}`)
      let preparing: ReturnType<typeof timed.prepareObjectQueries> | undefined
      await data.begin(async (tx) => {
        await tx`LOCK TABLE object_vectors IN ROW EXCLUSIVE MODE`
        preparing = timed.prepareObjectQueries(preparation)
        await waitForLockWait(connectionString, preparing)
        await waitForLockWaitLongerThan(connectionString, preparing, 400)
      })
      const result = await preparing!
      expect(result.warnings).not.toContainEqual(expect.stringContaining("could not be indexed"))
      expect(await hasPgVectorIndex(data, changed)).toBe(true)
    } finally {
      await timed.close()
    }
  } finally {
    await Promise.all([data.end(), storage.close()])
    await disposeTestStorage(created.storage)
  }
}, 60000)

/** Resolves once a session has waited on a lock for `millis`, or once `competing` settles. */
async function waitForLockWaitLongerThan(
  connectionString: string,
  competing: Promise<unknown>,
  millis: number
): Promise<void> {
  let settled = false
  competing.then(
    () => (settled = true),
    () => (settled = true)
  )
  const sql = createPgClient({ connectionString, schemaName: "public", max: 1 })
  try {
    for (const deadline = Date.now() + 10_000; !settled; await Bun.sleep(20)) {
      const [row] = await sql<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND now() - query_start > make_interval(secs => ${millis / 1000})`
      if ((row?.waiting ?? 0) > 0) return
      if (Date.now() > deadline) throw new Error(`No session waited on a lock for ${millis} ms.`)
    }
  } finally {
    await sql.end()
  }
}
