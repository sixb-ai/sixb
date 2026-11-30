import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { copyFile, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DuckDBInstance } from "@duckdb/node-api"
import { change, col, type DatasetDefinition, defineDataset } from "@sixb/core"
import type { DatasetRow, DatasetVersionRef } from "@sixb/core/lake-storage"
import { SQL } from "bun"
import { DuckLakeStorage, type DuckLakeStorageOptions } from "../src"
import { BRANCH_DATA_PATH } from "../src/internal/branch-files-endpoint"
import { BRANCH_POSTGRES_POOL } from "../src/internal/branch-lake"
import type { DuckLakeConnectionManager } from "../src/internal/ducklake-connection-manager"
import { BranchSchemas, branchDatabaseUrl } from "./branch-database"
import { serveProduction } from "./production-routes"
import { collectRows } from "./test-utils"

// A branch's lake catalog lives in its own PostgreSQL database: the slice production cut is
// imported there the first time the branch opens, whole or not at all, and the branch's DuckDB
// holds to the connections its role allows. Production keeps its catalog in PostgreSQL too, which
// stores the rows it inlines encoded.

const orders = defineDataset("catalog.orders", {
  schema: [
    col("id", "string"),
    col("customer", "string"),
    col("total", "decimal"),
    col("placedAt", "timestamp"),
    col("paid", "boolean"),
    col("details", "json", { nullable: true }),
  ],
  primaryKey: "id",
})

const SLICE = "lakeslice_branch_catalog"

/** A test on a production lake of its own, closed once its body settles. */
function lakeTest(name: string, run: (lake: ProductionLake) => Promise<void>) {
  test(name, async () => {
    const lake = await productionLake()
    try {
      await run(lake)
    } finally {
      await lake.close()
    }
  }, 60_000)
}

describe("a branch's lake catalog in its own database", () => {
  // Red check: in branch-catalog.ts `fillAndMove`, keep DuckLake's own rows (skip the DELETE):
  // the catalog holds a snapshot and a schema the slice does not. Or in catalog-slice.ts, leave
  // the inlined rows out of the cut: the slice no longer holds every row of its version.
  lakeTest("imports the slice whole, with every id and file production cut", async (lake) => {
    const { slicePath, served, version } = await lake.cut()
    const branch = lake.open(slicePath)
    try {
      expect(await sorted(branch.readRows({ datasetId: orders.id }))).toEqual(
        await sorted(lake.production.readRows(version))
      )
    } finally {
      await branch.close()
    }

    // The rows production kept in its catalog are served as a copy: the slice keeps none.
    expect([...served].some((path) => path.includes("-inlined-"))).toBe(true)
    const sliced = await sliceCatalog(slicePath)
    const imported = await branchCatalog(lake.schema)
    expect(
      Object.keys(sliced).filter((table) => table.startsWith("ducklake_inlined_data_"))
    ).toEqual(["ducklake_inlined_data_tables"])
    expect(sliced.ducklake_inlined_data_tables).toEqual([])

    // Every table as the slice holds it, but the data path, which is the branch's own.
    for (const [table, rows] of Object.entries(sliced)) {
      const expected =
        table === "ducklake_metadata"
          ? rows.map((row) => (row.key === "data_path" ? { ...row, value: BRANCH_DATA_PATH } : row))
          : rows
      expect({ table, rows: imported[table] }).toEqual({ table, rows: expected })
    }
  })

  // Red check: in branch-catalog.ts `importSlice`, use the branch's schema as the staging one
  // (`const staging = schema`) and leave it on failure (drop the catch's DROP SCHEMA): a failed
  // import leaves DuckLake's empty catalog there, which the next open attaches.
  lakeTest("keeps nothing of a failed import, and the next open imports again", async (lake) => {
    const { slicePath, version } = await lake.cut()

    // A slice whose last commit message holds a NUL byte, which DuckDB keeps and PostgreSQL
    // refuses: the import fails midway, after most tables are filled.
    const broken = join(lake.rootDir, "broken.ducklake")
    await copyFile(slicePath, broken)
    await withDuckDb(async (query) => {
      await query(`ATTACH '${broken}' AS slice`)
      await query(
        "UPDATE slice.ducklake_snapshot_changes SET commit_message = 'nul' || chr(0) WHERE snapshot_id = (SELECT max(snapshot_id) FROM slice.ducklake_snapshot_changes)"
      )
    })

    const failing = lake.open(broken)
    try {
      const error = await collectRows(failing.readRows({ datasetId: orders.id })).catch(
        (caught: unknown) => caught
      )
      expect(String(error)).toContain("could not be imported from its slice")
      expect(String(error)).toContain("Open the branch again")
    } finally {
      await failing.close()
    }
    expect(await lake.schemas()).toEqual([])

    const branch = lake.open(slicePath)
    try {
      expect((await collectRows(branch.readRows({ datasetId: orders.id }))).length).toBe(
        (await collectRows(lake.production.readRows(version))).length
      )
    } finally {
      await branch.close()
    }
    expect(await lake.schemas()).toEqual([lake.schema])
  })

  // Red check: in branch-catalog.ts, drop both the catalog check under the advisory lock and the
  // one after a failed import: the process that imports second fails.
  lakeTest("two processes opening a new branch at once import it once", async (lake) => {
    const { slicePath, version } = await lake.cut()
    const first = lake.open(slicePath, "first")
    const second = lake.open(slicePath, "second")
    try {
      const [left, right] = await Promise.all([
        sorted(first.readRows({ datasetId: orders.id })),
        sorted(second.readRows({ datasetId: orders.id })),
      ])
      const expected = await sorted(lake.production.readRows(version))
      expect(left).toEqual(expected)
      expect(right).toEqual(expected)
    } finally {
      await first.close()
      await second.close()
    }
    expect(await lake.schemas()).toEqual([lake.schema])
  })

  // Red check: in BranchFilesEndpoint.send, send the parts as `new Blob(parts.map(Bun.file))`:
  // Bun reads such a body as empty, and production keeps an empty file.
  lakeTest("writes a file DuckDB uploads in parts to production whole", async (lake) => {
    const { slicePath } = await lake.cut()
    const branch = lake.open(slicePath)
    try {
      const write = await branch.beginWrite({ dataset: orders, mode: "append" })
      await write.writeRows(
        Array.from({ length: 250_000 }, (_, index) => ({
          ...row(`large-${index}`, index),
          customer: `${Bun.hash(`a${index}`).toString(36)}${Bun.hash(`b${index}`).toString(36)}`,
        }))
      )
      await write.commit()

      const files = await lake.production.forks.branchFiles.list(SLICE, { prefix: "", limit: 10 })
      expect(Math.max(...files.files.map((file) => file.sizeBytes))).toBeGreaterThan(5 * 2 ** 20)
      expect(
        (await collectRows(branch.readRows({ datasetId: orders.id }))).filter((value) =>
          String(value.id).startsWith("large-")
        )
      ).toHaveLength(250_000)
    } finally {
      await branch.close()
    }
  })

  // Red check: drop `acquireMode` from BRANCH_POSTGRES_POOL: DuckDB's default, "force", opens a
  // connection past the pool whenever every one is taken.
  lakeTest(
    "opens its PostgreSQL connections from a pool of 3 that waits when all are taken",
    async (lake) => {
      const { slicePath } = await lake.cut()
      const branch = lake.open(slicePath)
      try {
        await collectRows(branch.readRows({ datasetId: orders.id }))
        const { connections } = branch as unknown as {
          readonly connections: DuckLakeConnectionManager
        }
        const settings = await connections.withAttachedRuntime((runtime) =>
          runtime.query(`
          SELECT
            current_setting('pg_pool_max_connections')::VARCHAR AS max_connections,
            current_setting('pg_pool_acquire_mode')::VARCHAR AS acquire_mode
        `)
        )
        expect(settings).toEqual([
          {
            max_connections: String(BRANCH_POSTGRES_POOL.maxConnections),
            acquire_mode: "wait",
          },
        ])
      } finally {
        await branch.close()
      }
    }
  )
})

function row(id: string, index: number): DatasetRow {
  return {
    id,
    customer: `Customer ${index % 13} — "naïve"`,
    total: `${index}.25`,
    placedAt: new Date(Date.UTC(2026, 10, 1, 9, 0, index % 60)),
    paid: index % 2 === 0,
    details: index % 3 === 0 ? null : { lines: index % 5, note: "à livrer" },
  }
}

function rows(count: number, prefix = "o"): DatasetRow[] {
  return Array.from({ length: count }, (_, index) => row(`${prefix}-${index}`, index))
}

async function sorted(read: AsyncIterable<DatasetRow>): Promise<string[]> {
  return (await collectRows(read)).map((value) => JSON.stringify(value)).sort()
}

async function withDuckDb<T>(
  run: (query: (sql: string) => Promise<Record<string, unknown>[]>) => Promise<T>
): Promise<T> {
  const instance = await DuckDBInstance.create(":memory:")
  const connection = await instance.connect()
  try {
    return await run(
      async (sql) =>
        (await connection.runAndReadAll(sql)).getRowObjectsJson() as Record<string, unknown>[]
    )
  } finally {
    connection.closeSync()
    instance.closeSync()
  }
}

/** Every row of every table of a slice file, in a stable order. */
async function sliceCatalog(slicePath: string): Promise<Record<string, Record<string, unknown>[]>> {
  return withDuckDb(async (query) => {
    await query(`ATTACH '${slicePath}' AS slice (READ_ONLY)`)
    const tables = await query(
      "SELECT table_name FROM duckdb_tables() WHERE database_name = 'slice'"
    )
    const catalog: Record<string, Record<string, unknown>[]> = {}
    for (const { table_name } of tables) {
      catalog[String(table_name)] = canonical(await query(`SELECT * FROM slice."${table_name}"`))
    }
    return catalog
  })
}

/** Every row of every table of the branch's catalog schema, in a stable order. */
async function branchCatalog(schema: string): Promise<Record<string, Record<string, unknown>[]>> {
  return withDuckDb(async (query) => {
    await query("LOAD postgres")
    const url = new URL(branchDatabaseUrl())
    await query(
      `ATTACH 'host=${url.hostname} port=${url.port} dbname=postgres user=${url.username} password=${url.password}' AS branch (TYPE postgres, SCHEMA '${schema}', READ_ONLY)`
    )
    const tables = await query(
      `SELECT table_name FROM duckdb_tables() WHERE database_name = 'branch' AND schema_name = '${schema}'`
    )
    const catalog: Record<string, Record<string, unknown>[]> = {}
    for (const { table_name } of tables) {
      catalog[String(table_name)] = canonical(
        await query(`SELECT * FROM branch."${schema}"."${table_name}"`)
      )
    }
    return catalog
  })
}

function canonical(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows
    .map((value) =>
      Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
    )
    .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
}

/** A production lake on a PostgreSQL catalog, and the branch catalogs a test opens from it. */
async function productionLake() {
  const rootDir = await mkdtemp(join(tmpdir(), "sixb-ducklake-branch-catalog-"))
  const id = randomUUID().replaceAll("-", "").slice(0, 12)
  const url = new URL(branchDatabaseUrl())
  const options: DuckLakeStorageOptions = {
    catalog: {
      type: "postgres",
      host: url.hostname,
      port: Number(url.port),
      database: url.pathname.slice(1),
      user: url.username,
      password: url.password,
      metadataSchema: `catalog_production_${id}`,
    },
    dataPath: join(rootDir, "data"),
    // A branch's DuckDB uploads a file of more than 5 MB in parts, as it does past 80 MB.
    setupSql: ["SET s3_uploader_max_filesize = '50MB'", "SET s3_uploader_max_parts_per_file = 10"],
  }
  const production = new DuckLakeStorage(options)
  const branches = new BranchSchemas()
  const schema = branches.database("catalog").schema
  const routes: { stop(): void }[] = []
  let served: ReadonlySet<string> = new Set()

  /**
   * Orders in a file with deleted rows, then a few in production's catalog, encoded there, and a
   * deleted row of the file kept in the catalog too; cut as one slice.
   */
  async function cut() {
    await production.createDataset(orders)
    const write = await production.beginWrite({ dataset: orders, mode: "snapshot" })
    await write.writeRows(rows(2_000))
    await write.commit()
    await merge(production, orders, [
      change.delete({ id: "o-1" }),
      ...rows(4, "inlined").map((value) => change.upsert(value)),
    ])

    const point = await production.forks.currentPoint()
    const at = await production.forks.versionsAt({ point, datasetIds: [orders.id] })
    const version: DatasetVersionRef = {
      datasetId: orders.id,
      versionId: `${at.get(orders.id)?.versionId}`,
    }
    const slicePath = join(rootDir, "slice.ducklake")
    served = await production.forks.writeSlice({
      point,
      versions: [version],
      path: slicePath,
      record: async () => undefined,
    })
    return { slicePath, served, version }
  }

  /** The branch, as a process with its own cache opens it. */
  function open(slicePath: string, cache = "cache") {
    const route = serveProduction(production, served, SLICE)
    routes.push(route)

    return production.openBranch({
      database: { url: branchDatabaseUrl(), schema },
      slice: () => slicePath,
      production: {
        sliceFilesUrl: route.sliceFilesUrl,
        branchFilesUrl: route.branchFilesUrl,
        token: () => "token",
      },
      cacheDirectory: join(rootDir, cache),
    })
  }

  /** The branch's schema and any staging schema of its import, as PostgreSQL lists them. */
  async function schemas(): Promise<string[]> {
    const sql = new SQL({ url: branchDatabaseUrl(), max: 1 })
    try {
      const listed = await sql`
        SELECT DISTINCT n.nspname FROM pg_namespace n JOIN pg_class c ON c.relnamespace = n.oid
        WHERE n.nspname LIKE ${`${schema}%`}
        ORDER BY n.nspname
      `
      return listed.map((row: { nspname: string }) => row.nspname)
    } finally {
      await sql.close()
    }
  }

  return {
    rootDir,
    production,
    schema,
    cut,
    open,
    schemas,
    async close() {
      for (const route of routes) route.stop()
      await production.close()
      await branches.drop()

      const sql = new SQL({ url: branchDatabaseUrl(), max: 1 })
      try {
        await sql.unsafe(`DROP SCHEMA IF EXISTS "catalog_production_${id}" CASCADE`)
      } finally {
        await sql.close()
      }
      await rm(rootDir, { recursive: true, force: true })
    },
  }
}

type ProductionLake = Awaited<ReturnType<typeof productionLake>>

async function merge(
  lake: DuckLakeStorage,
  dataset: DatasetDefinition,
  changes: Parameters<Awaited<ReturnType<DuckLakeStorage["beginMerge"]>>["writeChanges"]>[0]
): Promise<void> {
  const session = await lake.beginMerge({ dataset })
  await session.writeChanges(changes)
  await session.commit()
}
