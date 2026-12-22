import { expect, test } from "bun:test"
import { defineObjectType, link, OntologyRegistry, prop } from "@sixb/core"
import { createMaterializerTestFixture } from "@sixb/core/testing"
import { listPgIncidentLinks } from "../src/ontology-storage/incident-links"
import { PgMaterializationStateReader } from "../src/ontology-storage/materialization-state"
import { releasePgUniqueValues } from "../src/ontology-storage/unique-values"
import { createPgClient, type SQLClient } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

interface PlanNode {
  readonly "Relation Name"?: string
  readonly "Actual Rows"?: number
  readonly "Actual Loops"?: number
  readonly "Rows Removed by Filter"?: number
  readonly "Rows Removed by Join Filter"?: number
  readonly Plans?: readonly PlanNode[]
}
function visits(node: PlanNode, relation: string): number {
  return (
    (node["Relation Name"] === relation
      ? ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0)) *
        (node["Actual Loops"] ?? 0)
      : 0) + (node.Plans ?? []).reduce((count, child) => count + visits(child, relation), 0)
  )
}
async function visitedRows(
  sql: SQLClient,
  query: ReturnType<SQLClient["unsafe"]>,
  relation: string
) {
  const rows = await sql`EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) ${query}`
  const plan = rows[0]?.["QUERY PLAN"] as readonly { readonly Plan: PlanNode }[]
  return visits(plan[0]!.Plan, relation)
}

/** Waits for the storage to analyze `links` in the background, holding this many. */
async function analyzedLinks(sql: SQLClient, count: number): Promise<void> {
  for (;;) {
    const [links] = await sql<{ rows: number }[]>`
      SELECT reltuples::float8 AS rows FROM pg_class WHERE oid = 'links'::regclass`
    if (links!.rows >= count) return
    await Bun.sleep(20)
  }
}

// Red proof: in `PostgresStorage.transaction`, drop `this.statistics.committed(changes)`: nothing
// analyzes the tables, and the test ends at its timeout. Without the wait, the cold lookup scans
// every link.
test("a bulk load leaves selective statistics for the next sparse projection", async () => {
  const { storage, schemaName, connectionString } = await createTestStorage()
  const sql = createPgClient({ connectionString, schemaName, max: 1 })
  try {
    await sql.unsafe(
      "ALTER TABLE links SET (autovacuum_enabled=false); ALTER TABLE objects_default SET (autovacuum_enabled=false); ANALYZE links"
    )
    const Device = defineObjectType({
      id: "Device",
      name: "Device",
      properties: [prop("id", "string", { primary: true, required: true })],
      links: [link.self("parent", { cardinality: "one" })],
    })
    const fixture = createMaterializerTestFixture({
      projectId: "p",
      ontology: new OntologyRegistry({ sources: [Device] }),
      storage,
    })
    const refs = Array.from({ length: 20_000 }, (_, i) => ({
      objectTypeId: "Device",
      primaryId: String(i),
    }))
    const links = refs.slice(1).map((source) => ({ source, linkId: "parent", target: refs[0]! }))
    await fixture.seed({
      objects: refs.map((ref) => ({ ref, properties: { id: ref.primaryId } })),
      links: links.map((ref) => ({ ref })),
    })
    await analyzedLinks(sql, links.length)

    const seen: number[] = []
    const observed = new Proxy(sql, {
      apply(target, thisArg, args: unknown[]) {
        const query = Reflect.apply(target, thisArg, args) as ReturnType<SQLClient["unsafe"]>
        if (
          !Array.isArray(args[0]) ||
          !args[0].some(
            (part) => typeof part === "string" && part.includes("SELECT links.* FROM links")
          )
        )
          return query
        return (async () => {
          seen.push(await visitedRows(sql, query, "links"))
          return query
        })()
      },
    })
    const states = await new PgMaterializationStateReader(observed, "p").linkStates(
      links.slice(0, 100)
    )
    expect(states.every((state) => state.effective !== null)).toBe(true)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBeLessThan(500)
  } finally {
    await sql.end()
    await disposeTestStorage(storage)
  }
}, 60_000)

// The tables are empty when analyzed, or never were. Red proof: end an index of migration 153 before
// the far end of the link, and each page reads and sorts them all; or drop the inner ORDER BY of
// `listPgIncidentLinks`, and each object reads all of its links.
for (const analyzed of [false, true]) {
  test(`reads a page of the links around an object ${analyzed ? "with stale" : "without"} statistics`, async () => {
    const { storage, schemaName, connectionString } = await createTestStorage()
    const sql = createPgClient({ connectionString, schemaName, max: 1 })
    try {
      for (const table of LINK_TABLES) {
        await sql.unsafe(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`)
        if (analyzed) await sql.unsafe(`ANALYZE ${table}`)
      }
      await insertHub(sql, { links: 3_000 })

      const visited: number[] = []
      const explained = new Proxy(sql, {
        apply(target, thisArg, args: unknown[]) {
          const query = Reflect.apply(target, thisArg, args) as ReturnType<SQLClient["unsafe"]>
          if (!String(args[0]).includes("SELECT page.*")) return query
          return (async () => {
            const relations = ["links", "ontology_link_overrides", "ontology_source_rows"]
            const rows = await sql`EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) ${query}`
            const [{ Plan }] = rows[0]!["QUERY PLAN"] as readonly [{ readonly Plan: PlanNode }]
            visited.push(relations.reduce((sum, relation) => sum + visits(Plan, relation), 0))
            return query
          })()
        },
      })

      for (const kind of ["effective", "asserted"] as const) {
        const page = await listPgIncidentLinks(explained, "p", {
          session: { providerToken: {} },
          kind,
          objects: [HUB, { objectTypeId: "Room", primaryId: "other" }],
          after: { source: { objectTypeId: "Room", primaryId: "1500" }, linkId: "in", target: HUB },
          limit: 100,
        })
        expect(page.links).toHaveLength(100)
        expect(page.next).toMatchObject({ object: 0 })
      }
      // One table names the links that exist. Edits, of two kinds, and a source assert the others.
      expect(visited).toEqual([101, 303])
    } finally {
      await sql.end()
      await disposeTestStorage(storage)
    }
  })
}

const HUB = { objectTypeId: "Building", primaryId: "hub" }
const LINK_TABLES = [
  "links",
  "ontology_link_overrides",
  "ontology_source_rows",
  "ontology_source_roots",
]

/** One object that as many others link to: each link exists, and is asserted three times over. */
async function insertHub(sql: SQLClient, { links }: { readonly links: number }): Promise<void> {
  await sql.unsafe(`
    INSERT INTO links (project_id, source_type_id, source_id, link_id, target_type_id, target_id,
      created_at, updated_at, last_commit_id)
    SELECT 'p', 'Room', n::text, 'in', 'Building', 'hub', now(), now(), 'c'
    FROM generate_series(1, ${links}) AS n;

    INSERT INTO ontology_link_overrides (project_id, identity_kind, identity_key, source_type_id,
      source_primary_id, link_id, target_type_id, target_primary_id, value, last_commit_id,
      updated_at)
    SELECT 'p', kind,
      CASE kind WHEN 'edge' THEN jsonb_build_array('Room', n::text, 'in', 'Building', 'hub')
        ELSE jsonb_build_array('Room', n::text, 'in') END,
      'Room', n::text, 'in', 'Building', 'hub',
      CASE kind WHEN 'edge' THEN '{"kind": "upsert"}'::jsonb
        ELSE '{"kind": "set", "target": {"objectTypeId": "Building", "primaryId": "hub"}}'::jsonb END,
      'c', now()
    FROM generate_series(1, ${links}) AS n, unnest(ARRAY['edge', 'slot']) AS kind;

    INSERT INTO ontology_sources (project_id, source_id, materialization_id, projection_run_id,
      projection_kind, protocol, status, dataset_id, dataset_version_id,
      dataset_version_created_at, projection_revision, ownership_hash, ontology_revision,
      root_count, assertion_count, created_at, ready_at, activated_at, last_commit_id, updated_at)
    VALUES ('p', 'rooms', 'm', 'r', 'link', 'replacement', 'active', 'd', 'v', now(), 'a', 'b', 'c',
      0, 0, now(), now(), now(), 'c', now());
    INSERT INTO ontology_source_roots (version_id, project_id, root_key)
    SELECT version_id, 'p', n::text FROM ontology_sources, generate_series(1, ${links}) AS n;
    INSERT INTO ontology_source_rows (root_id, entity_kind, source_type_id, source_primary_id,
      link_id, target_type_id, target_primary_id)
    SELECT id, 'link', 'Room', root_key, 'in', 'Building', 'hub' FROM ontology_source_roots;
  `)
}

/** The pairs of rows the joins of a plan compared to keep none of them. */
function rejectedPairs(node: PlanNode): number {
  return (
    (node["Rows Removed by Join Filter"] ?? 0) * (node["Actual Loops"] ?? 0) +
    (node.Plans ?? []).reduce((count, child) => count + rejectedPairs(child), 0)
  )
}

// Right after a first load nothing analyzed the table; a project that grew has statistics of a
// smaller one. Red proof: in `releasePgUniqueValues`, drop MATERIALIZED from `released`.
for (const analyzed of [false, true]) {
  test(`gives up values by their key ${analyzed ? "with" : "without"} statistics`, async () => {
    const { storage, schemaName, connectionString } = await createTestStorage()
    const sql = createPgClient({ connectionString, schemaName, max: 1 })
    try {
      await sql.unsafe("ALTER TABLE object_unique_values SET (autovacuum_enabled=false)")
      await sql`
        INSERT INTO object_unique_values (
          project_id, object_type_id, property_id, value_hash, value_key, primary_id
        )
        SELECT 'p', 'Person', 'badge', sha256(convert_to(n::text, 'UTF8')), n::text, n::text
        FROM generate_series(1, 3000) AS n
      `
      if (analyzed) await sql.unsafe("ANALYZE object_unique_values")

      const plans: PlanNode[] = []
      const explained = new Proxy(sql, {
        apply(target, thisArg, args: unknown[]) {
          const query = Reflect.apply(target, thisArg, args) as ReturnType<SQLClient["unsafe"]>
          if (!String(args[0]).includes("DELETE FROM object_unique_values")) return query
          return sql`EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF) ${query}`.then(([row]) => {
            plans.push((row!["QUERY PLAN"] as readonly { readonly Plan: PlanNode }[])[0]!.Plan)
          })
        },
      })
      const staged = JSON.stringify(Array.from({ length: 3_000 }, (_, i) => String(i + 1)))
      await releasePgUniqueValues(
        explained,
        "p",
        sql`
          SELECT 'Person' AS object_type_id, 'badge' AS property_id, value AS value_key,
            value AS primary_id
          FROM jsonb_array_elements_text(${staged}::text::jsonb) AS value
        `
      )

      expect(plans).toHaveLength(1)
      expect(rejectedPairs(plans[0]!)).toBeLessThan(10)
      const [left] = await sql`SELECT count(*)::int AS count FROM object_unique_values`
      expect(left!.count).toBe(0)
    } finally {
      await sql.end()
      await disposeTestStorage(storage)
    }
  })
}
