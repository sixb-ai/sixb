import { expect, test } from "bun:test"
import { jsonParameter } from "../src/ontology-storage/shared"
import { createPgClient } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

interface PlanNode {
  readonly "Relation Name"?: string
  readonly "Index Name"?: string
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

function indexOf(node: PlanNode, relation: string): string | undefined {
  if (node["Relation Name"] === relation) return node["Index Name"]
  for (const child of node.Plans ?? []) {
    const index = indexOf(child, relation)
    if (index) return index
  }
  return undefined
}

// Red proof: drop 138. The planner rates every index at one row for keys it cannot see, takes the
// smallest, `idx_links_target`, and reads every link to the hub for each key.
test("a link looked up by its whole key from an expression reads one row, whatever its target", async () => {
  const { storage, schemaName, connectionString } = await createTestStorage()
  const sql = createPgClient({ connectionString, schemaName, max: 1 })
  try {
    // Most links point at one hub, as a project's links to its own organization do, and sources
    // are fewer than targets: the planner rates the target index the most selective of the partial
    // ones, and the smaller of the target index and the primary key.
    await sql`
      INSERT INTO links (
        project_id, source_type_id, source_id, link_id, target_type_id, target_id,
        created_at, updated_at, last_commit_id
      )
      SELECT 'p', 'Source' || (n % 46), 'source-' || (n % 500), 'link' || (n % 52),
        CASE WHEN n % 10 < 4 THEN 'Organization' ELSE 'Target' || (n % 28) END,
        CASE WHEN n % 10 < 4 THEN 'hub' ELSE 'target-' || (n % 5000) END,
        now(), now(), 'commit'
      FROM generate_series(1, 110000) AS n
      ON CONFLICT DO NOTHING
    `
    await sql`ANALYZE links`

    // Keys of links to the hub, as a replacement plan holds them: JSON text, read per row.
    await sql`
      CREATE TEMP TABLE keys AS
      SELECT jsonb_build_array(source_type_id, source_id, link_id, target_type_id, target_id)::text
        AS key
      FROM links WHERE target_id = 'hub' LIMIT 20
    `
    await sql`ANALYZE keys`
    const plan = await sql`
      EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF)
      SELECT (
        SELECT last_commit_id FROM links
        WHERE project_id = 'p' AND source_type_id = (keys.key::jsonb->>0)
          AND source_id = (keys.key::jsonb->>1) AND link_id = (keys.key::jsonb->>2)
          AND target_type_id = (keys.key::jsonb->>3) AND target_id = (keys.key::jsonb->>4)
      )
      FROM keys
    `
    const root = (plan[0]?.["QUERY PLAN"] as readonly { readonly Plan: PlanNode }[])[0]!.Plan

    expect(visits(root, "links")).toBe(20)
  } finally {
    await sql.end()
    await disposeTestStorage(storage)
  }
}, 60_000)

// Red proof: drop 153. Statistics taken before the project had link rows rate both link indexes
// empty, and the planner reads a lookup by source through the target index: every link row, for
// each key.
test("a source's link rows are read from the index of the end they are looked up by", async () => {
  const { storage, schemaName, connectionString } = await createTestStorage()
  const sql = createPgClient({ connectionString, schemaName, max: 1 })
  try {
    // Rows without their roots, which the lookups do not read: no foreign key is checked.
    await sql`SET session_replication_role = replica`

    // Customers were imported and analyzed before any ticket linked to one.
    await sql`
      INSERT INTO ontology_source_rows (root_id, entity_kind, object_type_id, primary_id)
      SELECT n, 'object', 'Customer', 'customer-' || n FROM generate_series(1, 10000) AS n
    `
    await sql`ANALYZE ontology_source_rows`
    await sql`
      INSERT INTO ontology_source_rows (
        root_id, entity_kind, source_type_id, source_primary_id, link_id, target_type_id,
        target_primary_id
      )
      SELECT n, 'link', 'Ticket', 'ticket-' || n, 'customer', 'Customer', 'customer-' || n
      FROM generate_series(1, 10000) AS n
    `

    const keys = Array.from({ length: 20 }, (_, index) => ({
      source_type_id: "Ticket",
      source_primary_id: `ticket-${index + 1}`,
      link_id: "customer",
      target_type_id: "Customer",
      target_primary_id: `customer-${index + 1}`,
    }))
    const read = async (end: "source" | "target") => {
      const match =
        end === "source"
          ? sql`rows.source_type_id = requested.source_type_id
              AND rows.source_primary_id = requested.source_primary_id
              AND rows.link_id = requested.link_id`
          : sql`rows.target_type_id = requested.target_type_id
              AND rows.target_primary_id = requested.target_primary_id`
      const plan = await sql`
        EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF)
        SELECT found.* FROM jsonb_to_recordset(${jsonParameter(sql, keys)})
          AS requested(
            source_type_id TEXT, source_primary_id TEXT, link_id TEXT, target_type_id TEXT,
            target_primary_id TEXT
          )
        CROSS JOIN LATERAL (
          SELECT rows.root_id FROM ontology_source_rows AS rows
          WHERE rows.entity_kind = 'link' AND ${match}
          OFFSET 0
        ) AS found
      `
      const root = (plan[0]?.["QUERY PLAN"] as readonly { readonly Plan: PlanNode }[])[0]!.Plan
      return visits(root, "ontology_source_rows")
    }

    expect(await read("source")).toBe(20)
    expect(await read("target")).toBe(20)
  } finally {
    await sql.end()
    await disposeTestStorage(storage)
  }
}, 60_000)

// Red proof: drop 161. Without statistics the planner rates both indexes of link edits the same, and
// reads a lookup by source through the target index: every edit of the kind, for each key.
test("a link's edits are read from the index of the end they are looked up by, before any ANALYZE", async () => {
  const { storage, schemaName, connectionString } = await createTestStorage()
  const sql = createPgClient({ connectionString, schemaName, max: 1 })
  try {
    // Edits without their commit, which the lookups do not read: no foreign key is checked.
    await sql`SET session_replication_role = replica`
    // Autovacuum could analyze the table before the lookups, which would then prove nothing.
    await sql`ALTER TABLE ontology_link_overrides SET (autovacuum_enabled = false)`
    await sql`
      INSERT INTO ontology_link_overrides (
        project_id, identity_kind, identity_key, source_type_id, source_primary_id, link_id,
        target_type_id, target_primary_id, value, last_commit_id, updated_at
      )
      SELECT 'p', 'slot', jsonb_build_array('Ticket', 'ticket-' || n, 'customer'),
        'Ticket', 'ticket-' || n, 'customer', 'Customer', 'customer-' || n,
        jsonb_build_object('kind', 'set', 'target', jsonb_build_object(
          'objectTypeId', 'Customer', 'primaryId', 'customer-' || n
        )),
        'commit', now()
      FROM generate_series(1, 10000) AS n
    `

    const keys = Array.from({ length: 20 }, (_, index) => ({
      source_primary_id: `ticket-${index + 1}`,
      target_primary_id: `customer-${index + 1}`,
    }))
    const read = async (end: "source" | "target") => {
      const match =
        end === "source"
          ? sql`edits.source_type_id = 'Ticket'
              AND edits.source_primary_id = requested.source_primary_id
              AND edits.link_id = 'customer'`
          : sql`edits.target_type_id = 'Customer'
              AND edits.target_primary_id = requested.target_primary_id
              AND (edits.link_id, edits.source_type_id, edits.source_primary_id) > ('', '', '')`
      const plan = await sql`
        EXPLAIN (ANALYZE, FORMAT JSON, TIMING OFF)
        SELECT found.* FROM jsonb_to_recordset(${jsonParameter(sql, keys)})
          AS requested(source_primary_id TEXT, target_primary_id TEXT)
        CROSS JOIN LATERAL (
          SELECT edits.value FROM ontology_link_overrides AS edits
          WHERE edits.project_id = 'p' AND edits.identity_kind = 'slot' AND ${match}
          OFFSET 0
        ) AS found
      `
      const root = (plan[0]?.["QUERY PLAN"] as readonly { readonly Plan: PlanNode }[])[0]!.Plan
      return { index: indexOf(root, "ontology_link_overrides"), rows: root["Actual Rows"] }
    }

    // The wrong index compares its trailing columns inside the scan, so its rows do not show it.
    expect(await read("source")).toEqual({ index: "idx_ontology_link_overrides_source", rows: 20 })
    expect(await read("target")).toEqual({ index: "idx_ontology_link_overrides_target", rows: 20 })
  } finally {
    await sql.end()
    await disposeTestStorage(storage)
  }
}, 60_000)
