import { expect, test } from "bun:test"
import { createPgClient } from "../src/pg-client"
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
