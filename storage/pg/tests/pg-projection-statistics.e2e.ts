import { expect, test } from "bun:test"
import { defineObjectType, link, OntologyRegistry, prop } from "@sixb/core"
import { createMaterializerTestFixture } from "@sixb/core/testing"
import { PgMaterializationStateReader } from "../src/ontology-storage/materialization-state"
import { createPgClient, type SQLClient } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

interface PlanNode {
  readonly "Relation Name"?: string
  readonly "Actual Rows"?: number
  readonly "Actual Loops"?: number
  readonly "Rows Removed by Filter"?: number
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

// Red proof: remove the effective-table ANALYZE in finalize. The cold lookup scans all links.
test("a published bulk load leaves selective statistics for the next sparse projection", async () => {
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
    // Guard removal: restore unconditional ANALYZE for every >=1000-object publication.
    // The added small batch then changes reltuples, proving it repeated full statistics work.
    const [before] = await sql`SELECT reltuples FROM pg_class WHERE oid='objects_default'::regclass`
    await fixture.seed({
      objects: Array.from({ length: 1000 }, (_, i) => ({
        ref: { objectTypeId: "Device", primaryId: `additional-${i}` },
        properties: { id: `additional-${i}` },
      })),
    })
    const [after] = await sql`SELECT reltuples FROM pg_class WHERE oid='objects_default'::regclass`
    expect(Number(before!.reltuples)).toBeGreaterThan(0)
    expect(after!.reltuples).toBe(before!.reltuples)
  } finally {
    await sql.end()
    await disposeTestStorage(storage)
  }
}, 60_000)

// Removal proof: analyze a table whenever a tenth of it changes. A routine 1,000-row update of a
// 10,000-row type then runs a full ANALYZE in the commit path, which made them five times slower.
test("a routine update leaves statistics alone, and doubling a small type refreshes them", async () => {
  const { storage, schemaName, connectionString } = await createTestStorage()
  const sql = createPgClient({ connectionString, schemaName, max: 1 })
  try {
    await sql.unsafe("ALTER TABLE objects_default SET (autovacuum_enabled=false)")
    const Device = defineObjectType({
      id: "Device",
      name: "Device",
      properties: [
        prop("id", "string", { primary: true, required: true }),
        prop("batch", "string"),
      ],
    })
    const fixture = createMaterializerTestFixture({
      projectId: "p",
      ontology: new OntologyRegistry({ sources: [Device] }),
      storage,
    })
    const seed = (prefix: string, batch: string, from: number, count: number) =>
      fixture.seed({
        objects: Array.from({ length: count }, (_, i) => ({
          ref: { objectTypeId: "Device", primaryId: `${prefix}-${from + i}` },
          properties: { id: `${prefix}-${from + i}`, batch },
        })),
      })
    const analyzes = async () =>
      Number(
        (
          await sql`
            SELECT analyze_count FROM pg_stat_all_tables
            WHERE relid = 'objects_default'::regclass`
        )[0]?.analyze_count
      )

    await seed("d", "first", 0, 10_000)
    const seeded = await analyzes()
    expect(seeded).toBeGreaterThan(0)

    // Exactly a tenth of the table, which used to clear the threshold.
    await seed("d", "update", 0, 1_000)
    expect(await analyzes()).toBe(seeded)

    // More rows than it has, in one publication under the absolute floor.
    await sql.unsafe("TRUNCATE objects_default CASCADE")
    await seed("small", "second", 0, 1_000)
    await sql.unsafe("ANALYZE objects_default")
    const small = await analyzes()
    await seed("more", "third", 0, 1_500)
    expect(await analyzes()).toBe(small + 1)
  } finally {
    await sql.end()
    await disposeTestStorage(storage)
  }
}, 60_000)
