import { afterAll, beforeAll, expect, test } from "bun:test"
import type { ObjectQuery } from "@sixb/core"
import { compileSelectedObjectReadScope } from "@sixb/core/storage"
import type { PostgresStorage } from "../src"
import { compilePgSelectedObjectReadSource } from "../src/objects/read-scope"
import { PgObjectReader } from "../src/objects/reader"
import { createPgClient, type SQL, type SQLClient, type SqlParameter } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

// PostgreSQL has no statistics on what a shared link reaches, so it plans for one row whatever the
// number. A statement that leaves it to pick the joins gets nested loops: traversing to 300 objects
// compared 13 million rows and took over 2 seconds. This counts the rows each plan goes through,
// which is the same on every machine.
//
// Reproduce: remove `looksUpByHash` from the selected source in read-scope.ts and a traversal goes
// through millions of rows. Look a link's properties up in the reached links, once per link, instead
// of joining `_sixb_scope_link_grants`, and a list of links goes through 90,000.

const projectId = "pg-scoped-read-work"
const SourceType = "WorkSource"
const TargetType = "WorkTarget"
const linked = 300

let storage: PostgresStorage
let sql: SQL

beforeAll(async () => {
  const created = await createTestStorage()
  storage = created.storage
  sql = createPgClient({
    connectionString: created.connectionString,
    schemaName: created.schemaName,
    max: 1,
  })

  const insertObjects = (type: string, count: number) =>
    sql.unsafe(
      `
        INSERT INTO objects (
          project_id, object_type_id, primary_id, properties,
          created_at, updated_at, version, last_commit_id
        )
        SELECT $1, $2, 'o-' || n, jsonb_build_object('id', 'o-' || n), now(), now(), 1, 'test'
        FROM generate_series(1, $3::int) AS n
      `,
      [projectId, type, count]
    )
  await insertObjects(SourceType, 1)
  await insertObjects(TargetType, linked)
  await sql.unsafe(
    `
      INSERT INTO links (
        project_id, source_type_id, source_id, link_id, target_type_id, target_id,
        properties, created_at, updated_at, last_commit_id
      )
      SELECT $1, $2, 'o-1', 'items', $3, 'o-' || n,
        jsonb_build_object('position', n, 'hidden', true), now(), now(), 'test'
      FROM generate_series(1, $4::int) AS n
    `,
    [projectId, SourceType, TargetType, linked]
  )
  // Vacuumed, so that an index can answer without the table.
  await sql.unsafe("VACUUM ANALYZE objects, links")
})

afterAll(async () => {
  await sql?.end()
  if (storage) await disposeTestStorage(storage)
})

const source = compilePgSelectedObjectReadSource(
  projectId,
  compileSelectedObjectReadScope({
    kind: "selected",
    roots: [
      {
        anchor: { objectTypeId: SourceType, primaryId: "o-1" },
        node: {
          objects: [{ objectTypeId: SourceType, propertyIds: ["id"] }],
          links: [
            {
              definitions: [
                {
                  sourceObjectTypeId: SourceType,
                  linkId: "items",
                  targetObjectTypeIds: [TargetType],
                  propertyIds: ["position"],
                },
              ],
              target: { objects: [{ objectTypeId: TargetType, propertyIds: ["id"] }], links: [] },
            },
          ],
        },
      },
    ],
  }),
  10_000
)

interface PlanNode {
  readonly "Actual Rows": number
  readonly "Actual Loops": number
  readonly "Rows Removed by Filter"?: number
  readonly "Rows Removed by Join Filter"?: number
  readonly Plans?: readonly PlanNode[]
  readonly "Node Type": string
  readonly "Index Name"?: string
  readonly "Relation Name"?: string
}

/** The rows a plan's nodes return and drop, over all their loops. */
function rowsThrough(node: PlanNode): number {
  const own =
    node["Actual Rows"] +
    (node["Rows Removed by Filter"] ?? 0) +
    (node["Rows Removed by Join Filter"] ?? 0)

  return (node.Plans ?? []).reduce(
    (total, child) => total + rowsThrough(child),
    own * node["Actual Loops"]
  )
}

/** How a plan reads the partitions of objects: the kind of scan and its index. */
function objectReads(node: PlanNode | undefined): string[] {
  if (!node) return []

  const own = node["Relation Name"]?.startsWith("objects")
    ? [`${node["Node Type"]} ${node["Index Name"]}`]
    : []
  return [...own, ...(node.Plans ?? []).flatMap(objectReads)]
}

/** What a read answers, and the most rows one of its statements goes through. */
async function measured<T>(read: (reader: PgObjectReader) => Promise<T>) {
  let rows = 0
  const client = {
    unsafe: async (statement: string, args?: SqlParameter[]) => {
      const [explained] = await sql.unsafe<{ "QUERY PLAN": { Plan: PlanNode }[] }[]>(
        `EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement}`,
        args
      )
      const plan = explained?.["QUERY PLAN"][0]?.Plan
      if (!plan) throw new Error("expected a plan")

      rows = Math.max(rows, rowsThrough(plan))
      return sql.unsafe(statement, args)
    },
  } as unknown as SQLClient

  return { value: await read(new PgObjectReader(client, source)), rows }
}

const traverse = (direction: "outgoing" | "incoming", from: string): ObjectQuery => ({
  kind: "page",
  pageSize: 20,
  input: {
    kind: "traverse",
    direction,
    linkId: "items",
    input: { kind: "start", objectTypeId: from },
  },
})

// Each object goes through some 30 nodes of the largest plan.
const maxRows = linked * 100

test("a traversal goes through each linked object a fixed number of times", async () => {
  const outgoing = await measured((reader) =>
    reader.queryObjects({ projectId, query: traverse("outgoing", SourceType) })
  )
  expect(outgoing.value.total).toBe(linked)
  expect(outgoing.value.objects).toHaveLength(20)
  expect(outgoing.rows).toBeLessThan(maxRows)

  const incoming = await measured((reader) =>
    reader.queryObjects({ projectId, query: traverse("incoming", TargetType) })
  )
  expect(incoming.value.objects.map((row) => row.primaryId)).toEqual(["o-1"])
  expect(incoming.rows).toBeLessThan(maxRows)

  // Counted from one source type, stored tables have a statement of their own.
  const sources = await measured((reader) =>
    reader.countObjects({
      projectId,
      query: {
        kind: "traverse",
        direction: "incoming",
        linkId: "items",
        sourceObjectTypeId: SourceType,
        input: { kind: "start", objectTypeId: TargetType },
      },
    })
  )
  expect(sources.value).toEqual({ count: 1 })
  expect(sources.rows).toBeLessThan(maxRows)
})

test("a union goes through each object a fixed number of times", async () => {
  const targets: ObjectQuery = { kind: "start", objectTypeId: TargetType }
  const query: ObjectQuery = { kind: "set", op: "union", inputs: [targets, targets] }

  const page = await measured((reader) => reader.queryObjects({ projectId, query }))
  expect(page.value.objects).toHaveLength(linked)
  expect(page.rows).toBeLessThan(maxRows)

  const count = await measured((reader) => reader.countObjects({ projectId, query }))
  expect(count.value).toEqual({ count: linked })
  expect(count.rows).toBeLessThan(maxRows)
})

test("checking that a linked object exists reads the primary key alone", async () => {
  // Reading more than the key costs a table read per link, and on a table without statistics
  // PostgreSQL took a smaller index and read every object of the type for each link. Reproduce:
  // read `*` for `target`.
  const { sql: probe, args } = source.traversalProbe
  const [explained] = await sql.unsafe<{ "QUERY PLAN": { Plan: PlanNode }[] }[]>(
    `EXPLAIN (FORMAT JSON) ${probe}`,
    args as SqlParameter[]
  )
  const reads = objectReads(explained?.["QUERY PLAN"][0]?.Plan)

  expect(reads.length).toBeGreaterThan(0)
  for (const read of reads) expect(read).toMatch(/^Index Only Scan .*pkey$/)
})

test("a list of links goes through each link a fixed number of times", async () => {
  const { value, rows } = await measured((reader) =>
    reader.listLinks({
      projectId,
      objectTypeId: SourceType,
      objectId: "o-1",
      linkId: "items",
    })
  )
  expect(value).toHaveLength(linked)
  expect(value.every((link) => Object.keys(link.properties ?? {}).join() === "position")).toBe(true)
  expect(rows).toBeLessThan(maxRows)
})
