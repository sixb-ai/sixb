import { afterAll, beforeAll, expect, test } from "bun:test"
import type { ObjectQuery } from "@sixb/core"
import {
  compileConditionalObjectReadScope,
  type ObjectQueryPreparationPlan,
  type ObjectVisibilityKeys,
} from "@sixb/core/storage"
import type { PostgresStorage } from "../src"
import { createPgConditionalReader } from "../src/objects/conditional-reader"
import { compilePgObjectCountQuery, compilePgObjectQuery } from "../src/objects/query-compiler"
import { findPgSortIndexRead, PgSortIndexCatalog } from "../src/objects/query-indexes"
import { preparePgVisibilityIndexes } from "../src/objects/visibility-indexes"
import { PgVisibilityStatisticsCatalog } from "../src/objects/visibility-statistics"
import { createPgClient, type SQL, type SqlParameter } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

let storage: PostgresStorage
let sql: SQL
let schemaName: string
const start: ObjectQuery = { kind: "start", objectTypeId: "User" }
const recent: ObjectQuery = {
  kind: "sort",
  input: start,
  fields: [{ kind: "property", propertyId: "createdAt", direction: "desc" }],
}

beforeAll(async () => {
  const created = await createTestStorage()
  storage = created.storage
  schemaName = created.schemaName
  sql = createPgClient({
    connectionString: created.connectionString,
    schemaName: created.schemaName,
    max: 2,
  })
  await sql.unsafe("CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public")
  await sql`INSERT INTO objects
    SELECT 'bench', 'User', lpad(n::text, 5, '0'),
      jsonb_build_object('createdAt', n, 'status', CASE WHEN n % 10 = 0 THEN 'archived' ELSE 'active' END,
        'text', CASE WHEN n = 123 THEN 'Literal%_' || chr(92) || 'Needle' ELSE 'ordinary profile ' || n END),
      now(), now(), 1, 'seed'
    FROM generate_series(1, 5000) n`
  await sql`INSERT INTO objects
    SELECT 'bench', 'Small', lpad(n::text, 3, '0'),
      CASE WHEN n % 7 = 0 THEN '{}'::jsonb ELSE jsonb_build_object('a', CASE WHEN n % 5 = 0 THEN NULL ELSE (n % 4)::text END) END
        || jsonb_build_object('b', n % 3), now(), now(), 1, 'seed'
    FROM generate_series(1, 80) n`
  await sql`INSERT INTO links
    SELECT 'bench', 'User', lpad(n::text, 5, '0'), 'group', 'Small', '001', NULL, now(), now(), 'seed'
    FROM generate_series(1, 5000) n`
  await storage.ensureObjectQueryIndexes([
    { projectId: "bench", objectTypeId: "Small", kind: "incomingLinks" },
    {
      projectId: "bench",
      objectTypeId: "User",
      kind: "sort",
      fields: [{ propertyId: "createdAt", direction: "desc" }],
    },
    { projectId: "bench", objectTypeId: "User", kind: "text", propertyId: "text" },
    { projectId: "bench", objectTypeId: "User", kind: "count", where: { status: "active" } },
  ])
  await sql.unsafe("VACUUM (ANALYZE) objects")
  await sql.unsafe("VACUUM (ANALYZE) links")
}, 30_000)

afterAll(async () => {
  await sql?.end()
  if (storage) await disposeTestStorage(storage)
})

async function explain(query: ObjectQuery) {
  const compiled = compilePgObjectQuery("bench", query, {
    includeTotal: false,
    sortIndex: await findPgSortIndexRead(sql, new PgSortIndexCatalog(), "bench", query),
  })
  const rows = await sql.unsafe(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${compiled.sql}`,
    compiled.args as SqlParameter[]
  )
  return rows[0]?.["QUERY PLAN"][0]
}

function endpointRowsVisited(plan: {
  Alias?: string
  "Actual Rows"?: number
  "Rows Removed by Filter"?: number
  Plans?: Parameters<typeof endpointRowsVisited>[0][]
}): number {
  const own =
    plan.Alias === "selected"
      ? (plan["Actual Rows"] ?? 0) + (plan["Rows Removed by Filter"] ?? 0)
      : 0
  return own + (plan.Plans ?? []).reduce((sum, child) => sum + endpointRowsVisited(child), 0)
}

function visitedRows(plan: {
  "Actual Rows"?: number
  "Actual Loops"?: number
  "Rows Removed by Filter"?: number
  Plans?: Parameters<typeof visitedRows>[0][]
}): number {
  return (
    ((plan["Actual Rows"] ?? 0) + (plan["Rows Removed by Filter"] ?? 0)) *
      (plan["Actual Loops"] ?? 0) +
    (plan.Plans ?? []).reduce((sum, child) => sum + visitedRows(child), 0)
  )
}

function groupedLookupLoops(plan: {
  "Index Cond"?: string
  "Actual Loops"?: number
  Plans?: Parameters<typeof groupedLookupLoops>[0][]
}): number {
  if (plan["Index Cond"]?.includes("ANY (")) return plan["Actual Loops"] ?? Infinity
  return Math.min(...(plan.Plans ?? []).map(groupedLookupLoops))
}

// Guard removal: restore query-compiler.ts from the PR #706 base. Both plan bounds fail
// on PostgreSQL 17 (full nested sort / cursor filtering instead of bounded index ranges).
test("first and deep pages read bounded index ranges", async () => {
  const first: ObjectQuery = { kind: "page", input: recent, pageSize: 40 }
  const firstPlan = await explain(first)
  expect(visitedRows(firstPlan.Plan)).toBeLessThan(500)
  expect(JSON.stringify(firstPlan)).toContain("sixb_query_")

  const anchor = compilePgObjectQuery("bench", first, { includeTotal: false })
  const token = anchor.nextPageToken(
    [{ object_type_id: "User", primary_id: "00500", properties: { createdAt: 500 } }],
    41
  )
  const deep: ObjectQuery = { ...first, pageToken: token }
  const deepPlan = await explain(deep)
  expect(visitedRows(deepPlan.Plan)).toBeLessThan(1000)
  const result = await storage.objects.queryObjects!({
    projectId: "bench",
    query: deep,
    includeTotal: false,
  })
  expect(result.objects[0]?.primaryId).toBe("00499")
  expect(result.objects).toHaveLength(40)
})

// Guard removal: create the conditional reader without `sortIndexes` (conditional-reader.ts). A
// member's first page then reads every active user to sort them.
test("a member's ordered page reads the same bounded index range", async () => {
  const statements: { sql: string; args: readonly unknown[] }[] = []
  const recorded = new Proxy(sql, {
    get: (target, property, receiver) =>
      property === "unsafe"
        ? (text: string, args?: SqlParameter[]) => {
            statements.push({ sql: text, args: args ?? [] })
            return target.unsafe(text, args)
          }
        : Reflect.get(target, property, receiver),
  })
  const member = createPgConditionalReader(
    recorded,
    {
      projectId: "bench",
      scope: compileConditionalObjectReadScope({
        kind: "conditional",
        conditions: [
          { objectTypeId: "User", predicate: { op: "eq", propertyId: "status", value: "active" } },
        ],
      }),
    },
    {
      sortIndexes: new PgSortIndexCatalog(),
      visibilityStatistics: new PgVisibilityStatisticsCatalog(),
      queryCapabilities: () => storage.objects.queryCapabilities(),
    }
  )

  const result = await member.queryObjects!({
    projectId: "bench",
    query: { kind: "page", input: recent, pageSize: 40 },
    includeTotal: false,
  })
  expect(result.objects[0]?.primaryId).toBe("04999")

  const page = statements.find((statement) => statement.sql.includes("UNION ALL"))
  expect(page).toBeDefined()
  const [plan] = await sql.unsafe(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${page!.sql}`,
    page!.args as SqlParameter[]
  )
  expect(visitedRows(plan?.["QUERY PLAN"][0].Plan)).toBeLessThan(500)
  expect(JSON.stringify(plan)).toContain("sixb_query_")
})

// Guard removal: have readsFewObjects (visibility-statistics.ts) return false. The outsider's page
// then walks the sort index through all 50,000 tickets to find none.
test("a member who sees few objects reads them before ordering them", async () => {
  // Three owners share the tickets; nobody else owns one.
  await sql`INSERT INTO objects
    SELECT 'bench', 'Ticket', lpad(n::text, 5, '0'),
      jsonb_build_object('openedAt', n, 'owner', jsonb_build_object('type', 'user', 'id', 'usr_' || (n % 3))),
      now(), now(), 1, 'seed'
    FROM generate_series(1, 50000) n`
  await storage.ensureObjectQueryIndexes([
    {
      projectId: "bench",
      objectTypeId: "Ticket",
      kind: "sort",
      fields: [{ propertyId: "openedAt" }],
    },
  ])

  const keys: ObjectVisibilityKeys = { kind: "user", propertyId: "owner" }
  const plan: ObjectQueryPreparationPlan = {
    projectId: "bench",
    objectTypes: [
      {
        objectTypeId: "Ticket",
        properties: [],
        indexes: [],
        links: [],
        visibility: [keys],
        vectors: [],
      },
    ],
  }
  const connection = await sql.reserve()
  try {
    await preparePgVisibilityIndexes(connection, schemaName, plan)
  } finally {
    connection.release()
  }

  const page = async (userId: string) => {
    const statements: { sql: string; args: readonly unknown[] }[] = []
    const recorded = new Proxy(sql, {
      get: (target, property, receiver) =>
        property === "unsafe"
          ? (text: string, args?: SqlParameter[]) => {
              statements.push({ sql: text, args: args ?? [] })
              return target.unsafe(text, args)
            }
          : Reflect.get(target, property, receiver),
    })
    const user = { type: "user", id: userId } as const
    const reader = createPgConditionalReader(
      recorded,
      {
        projectId: "bench",
        scope: compileConditionalObjectReadScope({
          kind: "conditional",
          conditions: [
            {
              objectTypeId: "Ticket",
              predicate: { op: "eq", propertyId: "owner", value: user, scalarKind: "userRef" },
              visibility: { keys: [keys], user },
            },
          ],
        }),
      },
      {
        sortIndexes: new PgSortIndexCatalog(),
        visibilityStatistics: new PgVisibilityStatisticsCatalog(),
        queryCapabilities: () => storage.objects.queryCapabilities(),
      }
    )

    const result = await reader.queryObjects!({
      projectId: "bench",
      query: {
        kind: "page",
        pageSize: 10,
        input: {
          kind: "sort",
          input: { kind: "start", objectTypeId: "Ticket" },
          fields: [{ kind: "property", propertyId: "openedAt", direction: "asc" }],
        },
      },
      includeTotal: false,
    })

    const statement = statements.at(-1)!
    const [explained] = await sql.unsafe(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${statement.sql}`,
      statement.args as SqlParameter[]
    )
    const queryPlan = explained?.["QUERY PLAN"][0]
    return { ids: result.objects.map((row) => row.primaryId), plan: queryPlan }
  }

  // An owner sees a third of the tickets: the walk stops at the page's last one.
  const owner = await page("usr_1")
  expect(owner.ids.slice(0, 3)).toEqual(["00001", "00004", "00007"])
  expect(JSON.stringify(owner.plan)).toContain("sixb_query_")
  expect(visitedRows(owner.plan.Plan)).toBeLessThan(500)

  // The statistics list no key of a reader who owns none: their tickets are read first.
  const outsider = await page("usr_9")
  expect(outsider.ids).toEqual([])
  expect(visitedRows(outsider.plan.Plan)).toBeLessThan(500)

  await sql`DELETE FROM objects WHERE object_type_id = 'Ticket'`
})

// Guard removal: let findPgSortIndexRead match forward walks only. The descending pages then sort
// every post; reading the index backwards without its null ranges sorts them too.
test("a descending page walks an ascending sort index backwards, null values last", async () => {
  // Pairs of posts share a time, and every hundredth has none.
  await sql`INSERT INTO objects
    SELECT 'bench', 'Post', lpad(n::text, 5, '0'),
      CASE WHEN n % 100 = 0 THEN '{}'::jsonb ELSE jsonb_build_object('at', n / 2) END,
      now(), now(), 1, 'seed'
    FROM generate_series(1, 5000) n`
  await storage.ensureObjectQueryIndexes([
    { projectId: "bench", objectTypeId: "Post", kind: "sort", fields: [{ propertyId: "at" }] },
  ])
  await sql.unsafe("ANALYZE objects")

  const newest: ObjectQuery = {
    kind: "sort",
    input: { kind: "start", objectTypeId: "Post" },
    fields: [{ kind: "property", propertyId: "at", direction: "desc" }],
  }
  const page = (pageToken?: string): ObjectQuery => ({
    kind: "page",
    input: newest,
    pageSize: 40,
    pageToken,
  })

  const first = await explain(page())
  expect(visitedRows(first.Plan)).toBeLessThan(500)
  expect(JSON.stringify(first)).toContain('"Scan Direction":"Backward"')

  // Ties come newest id first, and the posts without a time last, newest id first too.
  const at = (n: number) => (n % 100 === 0 ? undefined : Math.floor(n / 2))
  const expected = Array.from({ length: 5000 }, (_, i) => i + 1)
    .sort((a, b) => {
      const [left, right] = [at(a), at(b)]
      if (left === undefined || right === undefined) {
        return Number(left === undefined) - Number(right === undefined) || b - a
      }
      return right - left || b - a
    })
    .map((n) => String(n).padStart(5, "0"))

  const read: string[] = []
  const tokens: string[] = []
  let pageToken: string | undefined
  do {
    const result = await storage.objects.queryObjects!({
      projectId: "bench",
      query: page(pageToken),
      includeTotal: false,
    })
    read.push(...result.objects.map((row) => row.primaryId))
    pageToken = result.nextPageToken
    if (pageToken) tokens.push(pageToken)
  } while (pageToken)

  expect(read).toEqual(expected)

  // A page in the middle and the page that crosses into the posts without a time stay bounded.
  const crossing = tokens[Math.floor(4950 / 40) - 1]!
  for (const token of [tokens[60]!, crossing]) {
    expect(visitedRows((await explain(page(token))).Plan)).toBeLessThan(1000)
  }

  await sql`DELETE FROM objects WHERE object_type_id = 'Post'`
})

test("a high-fanout traversal pages through indexed endpoints and preserves totals", async () => {
  const traversed: ObjectQuery = {
    kind: "traverse",
    direction: "incoming",
    sourceObjectTypeId: "User",
    linkId: "group",
    input: { kind: "refs", refs: [{ objectTypeId: "Small", primaryId: "001" }] },
  }
  const query: ObjectQuery = { kind: "page", pageSize: 40, input: { ...recent, input: traversed } }
  const compiled = compilePgObjectQuery("bench", query, {
    includeTotal: false,
    sortIndex: await findPgSortIndexRead(sql, new PgSortIndexCatalog(), "bench", query),
  })
  expect(compiled.traversalProbe?.limit).toBe(1000)
  const probe = compiled.traversalProbe!
  expect(await sql.unsafe(probe.sql, probe.args as SqlParameter[])).toHaveLength(1001)
  const result = await storage.objects.queryObjects!({
    projectId: "bench",
    query,
    includeTotal: false,
  })
  expect(result.objects).toHaveLength(40)
  expect(result.objects[0]?.primaryId).toBe("05000")
  expect(result.nextPageToken).toBeDefined()
  const next = await storage.objects.queryObjects!({
    projectId: "bench",
    query: { ...query, pageToken: result.nextPageToken },
    includeTotal: false,
  })
  expect(next.objects[0]?.primaryId).toBe("04960")
  const full = await storage.objects.countObjects!({ projectId: "bench", query: traversed })
  expect(full.count).toBe(5000)
  const correlated = compilePgObjectQuery("bench", query, {
    includeTotal: false,
    correlatedTraversal: true,
    sortIndex: await findPgSortIndexRead(sql, new PgSortIndexCatalog(), "bench", query),
  })
  const rows = await sql.unsafe(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${correlated.sql}`,
    correlated.args as SqlParameter[]
  )
  expect(visitedRows(rows[0]?.["QUERY PLAN"][0].Plan)).toBeLessThan(1000)
  expect(correlated.totalSql).not.toContain("OFFSET 0")
  const withTotal = await storage.objects.queryObjects!({ projectId: "bench", query })
  expect(withTotal.total).toBe(5000)
  expect(withTotal.objects.map((row) => row.primaryId)).toEqual(
    result.objects.map((row) => row.primaryId)
  )
  const aggregate = compilePgObjectCountQuery("bench", traversed)
  const totalPlan = await sql.unsafe(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${aggregate.sql}`,
    aggregate.args as SqlParameter[]
  )
  expect(JSON.stringify(totalPlan)).toContain("Index Only Scan")
  // Removing incoming aggregate batching removes the grouped primary-key lookup on PG17.
  expect(groupedLookupLoops(totalPlan[0]?.["QUERY PLAN"][0].Plan)).toBeLessThan(100)
})

// Guard removal: drop compileEndpointTypes from compileTraversalRelation. The correlated plan then
// probes all 5,080 objects for an endpoint instead of the 80 of the link's target type.
test("a correlated traversal scans only the object types its link can reach", async () => {
  const query: ObjectQuery = {
    kind: "limit",
    limit: 10,
    input: {
      kind: "traverse",
      input: start,
      linkId: "group",
      direction: "outgoing",
      endpointObjectTypeIds: ["Small"],
    },
  }
  const compiled = compilePgObjectQuery("bench", query, {
    includeTotal: false,
    correlatedTraversal: true,
  })
  const rows = await sql.unsafe(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${compiled.sql}`,
    compiled.args as SqlParameter[]
  )

  expect(endpointRowsVisited(rows[0]?.["QUERY PLAN"][0].Plan)).toBeLessThanOrEqual(80)
})

// Guard removal: restore compileTextPredicate's position() expression. This plan loses
// its trigram bitmap index scan; the literal matching assertions also guard LIKE escaping.
// Removal proof: compare a date as text. It still returns the right rows, by scanning every one.
test("a date filter reads its equality index and matches exactly what comparing text would", async () => {
  await sql`INSERT INTO objects
    SELECT 'bench', 'Visit', lpad(n::text, 5, '0'),
      CASE
        WHEN n % 1000 = 0 THEN '{"on": null}'::jsonb
        WHEN n % 1000 = 1 THEN '{}'::jsonb
        ELSE jsonb_build_object('on', '2026-01-' || lpad((n % 28 + 1)::text, 2, '0'))
      END,
      now(), now(), 1, 'seed'
    FROM generate_series(1, 5000) n`
  await storage.ensureObjectQueryIndexes([
    { projectId: "bench", objectTypeId: "Visit", kind: "value", propertyId: "on" },
  ])
  await sql.unsafe("ANALYZE objects")

  const count = async (predicate: Extract<ObjectQuery, { kind: "filter" }>["predicate"]) => {
    const query: ObjectQuery = {
      kind: "limit",
      limit: 5000,
      input: {
        kind: "filter",
        input: { kind: "start", objectTypeId: "Visit" },
        predicate,
      },
    }
    const compiled = compilePgObjectQuery("bench", query)
    const args = compiled.args as SqlParameter[]
    const [row] = await sql.unsafe<{ "QUERY PLAN": { Plan: unknown }[] }[]>(
      `EXPLAIN (ANALYZE, FORMAT JSON) ${compiled.sql}`,
      args
    )
    const plan = row?.["QUERY PLAN"][0]?.Plan as Parameters<typeof visitedRows>[0]
    return { rows: (await sql.unsafe(compiled.sql, args)).length, visited: visitedRows(plan) }
  }
  const [{ matching }] = await sql<{ matching: number }[]>`
    SELECT count(*)::int AS matching FROM objects
    WHERE object_type_id = 'Visit' AND properties ->> 'on' = '2026-01-05'`
  const [{ either }] = await sql<{ either: number }[]>`
    SELECT count(*)::int AS either FROM objects
    WHERE object_type_id = 'Visit' AND properties ->> 'on' IN ('2026-01-05', '2026-01-06')`
  const [{ orNull }] = await sql<{ orNull: number }[]>`
    SELECT count(*)::int AS "orNull" FROM objects
    WHERE object_type_id = 'Visit'
      AND (properties ->> 'on' = '2026-01-05' OR jsonb_typeof(properties -> 'on') = 'null')`

  const equal = await count({
    propertyId: "on",
    op: "eq",
    value: "2026-01-05",
    scalarKind: "date",
  })
  expect(equal.rows).toBe(matching)
  expect(equal.visited).toBeLessThan(5000)

  const anyOf = await count({
    propertyId: "on",
    op: "in",
    values: ["2026-01-05", "2026-01-06"],
    scalarKind: "date",
  })
  expect(anyOf.rows).toBe(either)
  expect(anyOf.visited).toBeLessThan(5000)

  const withNull = await count({
    propertyId: "on",
    op: "in",
    values: ["2026-01-05", null],
    scalarKind: "date",
  })
  expect(withNull.rows).toBe(orNull)

  await sql`DELETE FROM objects WHERE object_type_id = 'Visit'`
})

test("substring search uses trigrams and treats wildcard characters literally", async () => {
  const query: ObjectQuery = { kind: "text", input: start, query: "AL%_\\NEE", fields: ["text"] }
  const plan = await explain(query)
  expect(JSON.stringify(plan)).toContain("Bitmap Index Scan")
  const result = await storage.objects.queryObjects!({
    projectId: "bench",
    query,
    includeTotal: false,
  })
  expect(result.objects.map((row) => row.primaryId)).toEqual(["00123"])
})

test("cursor ranges preserve mixed directions, ties, missing and explicit null values", async () => {
  for (const direction of ["asc", "desc"] as const) {
    const sorted: ObjectQuery = {
      kind: "sort",
      input: { kind: "start", objectTypeId: "Small" },
      fields: [
        { kind: "property", propertyId: "a", direction },
        { kind: "property", propertyId: "b", direction: direction === "asc" ? "desc" : "asc" },
      ],
    }
    const expected = await storage.objects.queryObjects!({
      projectId: "bench",
      query: sorted,
      includeTotal: false,
    })
    const ids: string[] = []
    let pageToken: string | undefined
    for (let i = 0; i < 20; i++) {
      const page = await storage.objects.queryObjects!({
        projectId: "bench",
        query: { kind: "page", input: sorted, pageSize: 7, pageToken },
        includeTotal: false,
      })
      ids.push(...page.objects.map((row) => row.primaryId))
      pageToken = page.nextPageToken
      if (!page.hasMore) break
    }
    expect(ids).toEqual(expected.objects.map((row) => row.primaryId))
    expect(new Set(ids).size).toBe(80)
  }
})

test("partial count indexes remain exact after writes and are idempotent", async () => {
  const definition = {
    projectId: "bench",
    objectTypeId: "User",
    kind: "count",
    where: { status: "active" },
  } as const
  const names = await storage.ensureObjectQueryIndexes([definition])
  expect(await storage.ensureObjectQueryIndexes([definition])).toEqual(names)
  const query: ObjectQuery = {
    kind: "filter",
    input: start,
    predicate: { op: "in", propertyId: "status", values: ["active"] },
  }
  const compiled = compilePgObjectCountQuery("bench", query)
  const plan = await sql.unsafe(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${compiled.sql}`,
    compiled.args as SqlParameter[]
  )
  expect(JSON.stringify(plan)).toContain("Index Only Scan")
  expect((await storage.objects.countObjects!({ projectId: "bench", query })).count).toBe(4500)
  await sql`UPDATE objects SET properties = jsonb_set(properties, '{status}', '"archived"') WHERE project_id = 'bench' AND object_type_id = 'User' AND primary_id = '00001'`
  expect((await storage.objects.countObjects!({ projectId: "bench", query })).count).toBe(4499)
  await sql`DELETE FROM objects WHERE project_id = 'bench' AND object_type_id = 'User' AND primary_id = '00002'`
  expect((await storage.objects.countObjects!({ projectId: "bench", query })).count).toBe(4498)
})

test("index definitions safely quote identifiers and reject invalid inputs before DDL", async () => {
  const names = await storage.ensureObjectQueryIndexes([
    {
      projectId: "p'\\?",
      objectTypeId: "t'",
      kind: "sort",
      fields: [{ propertyId: "x'); DROP TABLE objects; --" }],
    },
  ])
  expect(names).toHaveLength(1)
  expect((await sql`SELECT count(*) AS count FROM objects`)[0]?.count).toBe("5079")
  await expect(
    storage.ensureObjectQueryIndexes([
      { projectId: "bench", objectTypeId: "User", kind: "sort", fields: [] },
    ])
  ).rejects.toThrow("one and eight")
  await expect(
    storage.transaction(async () => storage.ensureObjectQueryIndexes([]))
  ).rejects.toThrow()
})

// The plan this prevents needs far more rows than a test seeds: on a production copy, a home page
// query went from 71 ms to 3,298 ms, reading 1.15M rows through an ascending index for its null rank.
test("connections leave incremental sort off", async () => {
  const [row] = await sql<{ enable_incremental_sort: string }[]>`SHOW enable_incremental_sort`
  expect(row?.enable_incremental_sort).toBe("off")
})

// Reproduce: remove `jit` from createPgClient's startup parameters, and this reads the server's
// default, "on". A member's read over many partitions then compiled for seconds, until the server
// killed the backend for its memory.
test("connections leave JIT off", async () => {
  const [row] = await sql<{ jit: string }[]>`SHOW jit`
  expect(row?.jit).toBe("off")
})
