import { expect, test } from "bun:test"
import { defineObjectType, link, OntologyRegistry, prop } from "@sixb/core"
import { createMaterializerTestFixture } from "@sixb/core/testing"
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
