import { afterAll, beforeAll, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { change, col, defineDataset, defineMarking, migrateStorage, SixbHost } from "@sixb/core"
import { dropLakeSlice, issueLakeSliceToken, writeLakeSlice } from "@sixb/core/internal/lake-slices"
import {
  exportSnapshot,
  hostSnapshotSource,
  type SnapshotLakeSlice,
} from "@sixb/core/internal/snapshots"
import type { DatasetRow } from "@sixb/core/lake-storage"
import { createTestSixb } from "@sixb/core/testing"
import { SQL } from "bun"
import { DuckLakeStorage } from "../../../storage/ducklake/src"
import { PostgresStorage } from "../../../storage/pg/src"
import { decodeSnapshot, type SnapshotRecord } from "../../core/src/snapshots/format"
import { createTestRuntimeDeps } from "../../core/tests/test-runtime-deps"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

// The read path of a branch: production cuts the slice of every dataset for one person, its API
// serves the slice's files to the slice token, and a branch lake attached to the slice reads
// production's rows in place. Production's lake runs on a PostgreSQL catalog, as in production.

const financial = defineMarking("financial")
const orders = defineDataset("erp.orders", {
  schema: [col("id", "string"), col("customer", "string"), col("total", "float64")],
  primaryKey: "id",
})
const invoices = defineDataset("erp.invoices", {
  schema: [col("id", "string"), col("amount", "decimal", { markings: [financial] })],
  primaryKey: "id",
})
const payroll = defineDataset("hr.payroll", {
  schema: [col("id", "string"), col("salary", "float64")],
  primaryKey: "id",
})
// Nobody holds a grant or a clearance for these: a slice holds every dataset all the same.

const id = randomUUID().replaceAll("-", "_")
const storageSchema = `lake_slices_${id}`
const lakeSchema = `lake_slices_catalog_${id}`
// Each branch's lake catalog, in a schema of its own named from this one.
const branchSchema = `branch_${id.slice(0, 12)}`
let rootDir: string
let storage: PostgresStorage
let production: DuckLakeStorage
let server: ReturnType<typeof Bun.serve>

beforeAll(async () => {
  if (!process.env.DATABASE_URL) {
    throw new Error("Run server E2E tests with bun run test:e2e to provision the test database")
  }
  rootDir = await mkdtemp(join(tmpdir(), "sixb-lake-slices-"))
  storage = new PostgresStorage({
    connectionString: process.env.DATABASE_URL,
    schemaName: storageSchema,
    max: 2,
  })
  await migrateStorage(storage)

  const database = new URL(process.env.DATABASE_URL)
  production = new DuckLakeStorage({
    catalog: {
      type: "postgres",
      host: database.hostname,
      port: Number(database.port),
      database: database.pathname.slice(1),
      user: decodeURIComponent(database.username),
      password: decodeURIComponent(database.password),
      metadataSchema: lakeSchema,
    },
    dataPath: join(rootDir, "production"),
  })
}, 60_000)

afterAll(async () => {
  await server?.stop(true)
  await production?.close()
  await storage?.close()
  const sql = new SQL({ url: process.env.DATABASE_URL, max: 1 })
  try {
    await sql.unsafe(`DROP SCHEMA IF EXISTS "${storageSchema}" CASCADE`)
    await sql.unsafe(`DROP SCHEMA IF EXISTS "${lakeSchema}" CASCADE`)
    const branches =
      await sql`SELECT nspname FROM pg_namespace WHERE nspname LIKE ${`${branchSchema}%`}`
    for (const { nspname } of branches) {
      await sql.unsafe(`DROP SCHEMA IF EXISTS "${nspname}" CASCADE`)
    }
  } finally {
    await sql.close()
  }
  await rm(rootDir, { recursive: true, force: true })
  setSystemTime()
})

describe("a branch reads production's datasets in place", () => {
  // Red check: in writeLakeSlice, keep only the datasets a person may view, or those without a
  // marked column: the invoices or the payroll are then missing from the branch.
  test("exact rows of every dataset, through the slice file route", async () => {
    setSystemTime(new Date("2026-11-24T10:00:00.000Z"))
    const host = productionHost()
    await seed(host)
    const app = createSixbApi(
      new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
    )
    server = Bun.serve({ port: 0, fetch: (request) => app.fetch(request) })
    const filesUrl = new URL("api/lake/slice-files/", server.url).toString()
    const branchFilesUrl = new URL("api/lake/branch-files/", server.url).toString()

    // Production: the slice for Alice, who holds no clearance for the invoices' amounts, and
    // her token. It holds every dataset all the same.
    const point = await production.forks.currentPoint()
    const slicePath = join(rootDir, "branch", "lake.ducklake")
    await Bun.write(join(rootDir, "branch", ".keep"), "")
    const slice = await writeLakeSlice(host, {
      userId: "usr_alice",
      point,
      path: slicePath,
      branch: "order-reminders",
    })
    const { token, expiresAt } = await issueLakeSliceToken(host, { sliceId: slice.id })
    await commitAfterPoint(host)

    const versionOf = (datasetId: string) =>
      `${slice.versions.find((version) => version.datasetId === datasetId)?.versionId}`
    expect(slice.versions.map((version) => version.datasetId).sort()).toEqual([
      invoices.id,
      orders.id,
      payroll.id,
    ])

    // The branch: the slice imported as its catalog, production's files read through the route.
    const branch = production.openBranch({
      database: { url: `${process.env.DATABASE_URL}`, schema: `${branchSchema}_alice` },
      slice: () => slicePath,
      production: { sliceFilesUrl: filesUrl, branchFilesUrl, token: () => token },
      cacheDirectory: join(rootDir, "branch", "cache"),
    })
    try {
      expect((await branch.listDatasets()).map((dataset) => dataset.id).sort()).toEqual([
        invoices.id,
        orders.id,
        payroll.id,
      ])

      const rows = await sorted(branch.readRows({ datasetId: orders.id }))
      expect(rows).toEqual(
        await sorted(production.readRows({ datasetId: orders.id, versionId: versionOf(orders.id) }))
      )
      expect(rows.length).toBe(2_000 - 300 - 2 + 3)
      expect(rows.some((row) => row.includes("after the point"))).toBe(false)

      // The marked amounts travel too.
      const amounts = await sorted(branch.readRows({ datasetId: invoices.id }))
      expect(amounts).toEqual(
        await sorted(
          production.readRows({ datasetId: invoices.id, versionId: versionOf(invoices.id) })
        )
      )
      expect(amounts).toHaveLength(50)
    } finally {
      await branch.close()
    }

    // A file outside the slice is refused to the same token: a payroll version written since,
    // as a later slice serves it.
    const files = async (id: string) =>
      (await host.storage.lakeSlices?.get({ projectId: host.id, id }))?.files ?? []
    await createTestSixb(host).datasets.ingest(payroll, {
      changes: Array.from({ length: 2_000 }, (_, index) =>
        change.upsert({ id: `emp-late-${index}`, salary: index })
      ),
    })
    const bobs = await writeLakeSlice(host, {
      userId: "usr_bob",
      point: await production.forks.currentPoint(),
      path: join(rootDir, "bob.ducklake"),
      branch: "b",
    })
    const alices = await files(slice.id)
    const [inside] = alices
    const outside = (await files(bobs.id)).find((path) => !alices.includes(path))
    const authorization = `Bearer ${token}`
    expect(outside).toBeDefined()
    expect(
      (await fetch(new URL(`${outside}`, filesUrl), { headers: { authorization } })).status
    ).toBe(404)
    expect(
      (await fetch(new URL(`${inside}`, filesUrl), { headers: { authorization } })).status
    ).toBe(200)

    // Once expired, the token reads nothing: neither the route nor a branch without a cache.
    setSystemTime(expiresAt)
    expect(
      (await fetch(new URL(`${inside}`, filesUrl), { headers: { authorization } })).status
    ).toBe(401)
    const logged = spyOn(console, "error").mockImplementation(() => undefined)
    const late = production.openBranch({
      database: { url: `${process.env.DATABASE_URL}`, schema: `${branchSchema}_late` },
      slice: () => slicePath,
      production: { sliceFilesUrl: filesUrl, branchFilesUrl, token: () => token },
      cacheDirectory: join(rootDir, "late", "cache"),
    })
    try {
      const refused = await sorted(late.readRows({ datasetId: orders.id })).catch((error) => error)
      expect(refused).toBeInstanceOf(Error)
    } finally {
      logged.mockRestore()
      await late.close()
    }
  }, 60_000)
})

describe("a branch writes its lake through production", () => {
  // Red check: in openLakeBranchFiles, keep a branch's files under any slice but the token's:
  // Bob's token reaches Alice's branch's files.
  test("into production's storage, under its slice's prefix, which its token alone reaches", async () => {
    const host = productionHost()
    await seed(host)
    const app = createSixbApi(
      new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
    )
    const api = Bun.serve({ port: 0, fetch: (request) => app.fetch(request) })
    const sliceFilesUrl = new URL("api/lake/slice-files/", api.url).toString()
    const branchFilesUrl = new URL("api/lake/branch-files/", api.url).toString()

    try {
      const point = await production.forks.currentPoint()
      const cut = async (userId: string, name: string) => {
        const slice = await writeLakeSlice(host, {
          userId,
          point,
          path: join(rootDir, `${name}.ducklake`),
          branch: name,
        })
        return { slice, ...(await issueLakeSliceToken(host, { sliceId: slice.id })) }
      }
      const mine = await cut("usr_alice", "writes-alice")
      const theirs = await cut("usr_bob", "writes-bob")
      const stored = await listFiles(join(rootDir, "production"))

      const open = (cache: string) =>
        production.openBranch({
          database: { url: `${process.env.DATABASE_URL}`, schema: `${branchSchema}_writes` },
          slice: () => join(rootDir, "writes-alice.ducklake"),
          production: { sliceFilesUrl, branchFilesUrl, token: () => mine.token },
          cacheDirectory: join(rootDir, "writes", cache),
        })
      const branch = open("first")
      try {
        const write = await branch.beginWrite({ dataset: orders, mode: "append" })
        await write.writeRows(
          Array.from({ length: 1_500 }, (_, index) => ({
            id: `branch-${index}`,
            customer: "written on the branch",
            total: index,
          }))
        )
        await write.commit()
      } finally {
        await branch.close()
      }

      // Another machine finds the branch's rows: its catalog and its files outlive the first.
      const reopened = open("second")
      try {
        const rows = await sorted(reopened.readRows({ datasetId: orders.id }))
        expect(rows.filter((row) => row.includes("written on the branch"))).toHaveLength(1_500)
      } finally {
        await reopened.close()
      }

      // The files are in production's storage, beside its data path, under Alice's slice alone.
      const kept = join(rootDir, "production-branch-files")
      const written = await listFiles(join(kept, mine.slice.id))
      expect(written.length).toBeGreaterThan(0)
      expect(await listFiles(join(kept, theirs.slice.id))).toEqual([])
      expect(await listFiles(join(rootDir, "production"))).toEqual(stored)

      const path = `${written[0]}`
      const as = (token: string) => ({ headers: { authorization: `Bearer ${token}` } })
      const url = (target: string) => new URL(target, branchFilesUrl)
      expect((await fetch(url(path), as(mine.token))).status).toBe(200)
      expect((await fetch(url(path), as(theirs.token))).status).toBe(404)
      expect((await fetch(url(path), { method: "DELETE", ...as(theirs.token) })).status).toBe(204)
      expect(await listFiles(join(kept, mine.slice.id))).toEqual(written)
      expect((await fetch(url(`..%2F${mine.slice.id}%2F${path}`), as(theirs.token))).status).toBe(
        400
      )

      // Dropping the slice deletes the files its branch wrote.
      await dropLakeSlice(host, mine.slice.id)
      expect(await listFiles(join(kept, mine.slice.id))).toEqual([])
      expect((await fetch(url(path), as(mine.token))).status).toBe(401)
    } finally {
      await api.stop(true)
    }
  }, 60_000)
})

describe("a snapshot for a branch", () => {
  // Red check: in export.ts `cutLakeSlice`, cut at a point of its own (`currentLakePoint` again)
  // rather than the snapshot's: the commit landing meanwhile is then in the slice, a moment after
  // the objects'.
  test("cuts the lake slice at the moment of its objects, whatever the lake commits meanwhile", async () => {
    const host = productionHost()
    await seed(host)
    const takenBy = { type: "user", id: "usr_alice" } as const

    // A dataset commit lands right after the snapshot took the lake's point, inside its read.
    const forks = production.forks
    const currentPoint = forks.currentPoint.bind(forks)
    let committed = false
    forks.currentPoint = async () => {
      const point = await currentPoint()
      if (!committed) {
        committed = true
        await commitAfterPoint(host)
      }
      return point
    }
    const slicePath = join(rootDir, "snapshot.ducklake")
    let cut: SnapshotLakeSlice | undefined
    const records: SnapshotRecord[] = []
    try {
      const snapshot = exportSnapshot(hostSnapshotSource(host), {
        takenBy,
        lake: {
          path: slicePath,
          branch: "order-reminders",
          onSlice: (slice) => {
            cut = slice
          },
        },
      })
      for await (const record of decodeSnapshot(snapshot)) records.push(record)
    } finally {
      forks.currentPoint = currentPoint
    }

    const manifest = records.find((record) => record.kind === "manifest")
    const version = cut?.slice.versions.find((held) => held.datasetId === orders.id)
    expect(manifest?.kind === "manifest" && manifest.lake?.catalogVersion).toBe(cut?.slice.point)
    expect(cut?.token.token).toBeString()

    // The slice holds the version of the snapshot's moment; the commit after it is production's
    // latest, and only there.
    const atPoint = await production.forks.versionsAt({
      point: `${cut?.slice.point}`,
      datasetIds: [orders.id],
    })
    const latest = await production.getLatestVersion(orders.id)
    expect(version?.versionId).toBe(`${atPoint.get(orders.id)?.versionId}`)
    expect(latest?.versionId).not.toBe(version?.versionId)
    const late = await sorted(production.readRows({ datasetId: orders.id }))
    expect(late.some((row) => row.includes("after the point"))).toBe(true)
  }, 60_000)

  // Red check: in export.ts `takeSnapshot`, drop the deletion of the slice when the read fails:
  // the failed snapshot's slice then stays live, holding production's files for two weeks.
  test("leaves no slice when it fails", async () => {
    const host = productionHost()
    const takenBy = { type: "user", id: "usr_alice" } as const
    const live = async () =>
      (await storage.lakeSlices.listLive({ projectId: host.id, liveAfter: new Date(0) })).length
    const before = await live()

    const snapshot = exportSnapshot(hostSnapshotSource(host), {
      takenBy,
      lake: {
        path: join(rootDir, "failed.ducklake"),
        branch: "order-reminders",
        onSlice: () => {
          throw new Error("the branch is gone")
        },
      },
    })
    const failed = await (async () => {
      for await (const _ of decodeSnapshot(snapshot)) void _
    })().catch((error: unknown) => error)

    expect(String(failed)).toContain("the branch is gone")
    expect(await live()).toBe(before)
  }, 60_000)

  // Red check: in export.ts `cutLakeSlice`, drop the `dropLakeSlice` call when the token fails:
  // the slice, whose cut had succeeded, stays live.
  test("deletes the slice it cut when its token cannot be issued", async () => {
    const host = productionHost()
    const takenBy = { type: "user", id: "usr_alice" } as const
    const live = async () =>
      (await storage.lakeSlices.listLive({ projectId: host.id, liveAfter: new Date(0) })).length
    const before = await live()

    const createGrant = storage.lakeSlices.createGrant.bind(storage.lakeSlices)
    storage.lakeSlices.createGrant = async () => {
      throw new Error("no grant today")
    }
    try {
      const snapshot = exportSnapshot(hostSnapshotSource(host), {
        takenBy,
        lake: { path: join(rootDir, "tokenless.ducklake"), branch: "b", onSlice: () => undefined },
      })
      const failed = await (async () => {
        for await (const _ of decodeSnapshot(snapshot)) void _
      })().catch((error: unknown) => error)

      expect(String(failed)).toContain("no grant today")
    } finally {
      storage.lakeSlices.createGrant = createGrant
    }
    expect(await live()).toBe(before)
  }, 60_000)
})

describe("a branch's change read across a pinned slice", () => {
  // On a PostgreSQL catalog with history, as in production. Red check: cut the slice without
  // `pinned`: it holds the latest version, and production's applied one is unknown to the branch.
  test("reads only the branch's change, from production's version", async () => {
    const host = productionHost()
    await seed(host)
    const app = createSixbApi(
      new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
    )
    const route = Bun.serve({ port: 0, fetch: (request) => app.fetch(request) })
    const alice = createTestSixb(host, {
      authorization: resolveAuthorizationContext({
        principal: { type: "user", id: "usr_alice" },
        groupIds: [staff.id],
        roles: host.definitions.security.listResolvedRoles(),
      }),
    })

    // A projection applied this version; production wrote another since.
    const applied = await production.getLatestVersion(orders.id)
    await commitAfterPoint(host)
    const slicePath = join(rootDir, "pinned.ducklake")
    const slice = await writeLakeSlice(host, alice, {
      point: await production.forks.currentPoint(),
      path: slicePath,
      branch: "pinned",
      pinned: [{ datasetId: orders.id, versionId: `${applied?.versionId}` }],
    })
    const { token } = await issueLakeSliceToken(host, alice, { sliceId: slice.id })
    const branch = production.openBranch({
      database: { url: `${process.env.DATABASE_URL}`, schema: `${branchSchema}_pinned` },
      slice: () => slicePath,
      production: {
        sliceFilesUrl: new URL("api/lake/slice-files/", route.url).toString(),
        branchFilesUrl: new URL("api/lake/branch-files/", route.url).toString(),
        token: () => token,
      },
      cacheDirectory: join(rootDir, "pinned", "cache"),
    })
    try {
      const merge = await branch.beginMerge({ dataset: orders })
      await merge.writeChanges([change.upsert({ id: "ord-branch", customer: "branch", total: 1 })])
      const committed = await merge.commit()
      expect(committed.version?.versionId).toBe("ducklake:branch:1")

      const changes = await branch.readChanges({
        datasetId: orders.id,
        fromVersionId: `${applied?.versionId}`,
        toVersionId: "ducklake:branch:1",
        keyColumns: ["id"],
        columns: ["id", "customer", "total"],
      })
      const read: unknown[] = []
      for await (const row of changes?.changes ?? []) read.push(row.after ?? row.before)
      await changes?.close()

      expect(read).toEqual([{ id: "ord-branch", customer: "branch", total: 1 }])
      expect(changes?.changeCount).toBe(1)
    } finally {
      await branch.close()
      route.stop(true)
    }
  }, 60_000)
})

function productionHost(): SixbHost {
  return new SixbHost({
    ...createTestRuntimeDeps(),
    id: "lake-slices-e2e",
    ontology: [],
    datasets: [orders, invoices, payroll],
    markings: [financial],
    storage,
    lakeStorage: production,
    auth: { id: "test", kind: "dev" },
  })
}

/** Orders with rows in files, deleted rows, and rows inlined in the catalog; invoices in a file. */
async function seed(host: SixbHost): Promise<void> {
  const trusted = createTestSixb(host)
  await trusted.datasets.ingest(orders, {
    changes: Array.from({ length: 2_000 }, (_, index) =>
      change.upsert({ id: `ord-${index}`, customer: `customer-${index % 25}`, total: index })
    ),
  })
  await trusted.datasets.ingest(orders, {
    changes: Array.from({ length: 300 }, (_, index) => change.delete({ id: `ord-${index * 5}` })),
  })
  await trusted.datasets.ingest(orders, {
    changes: [
      change.delete({ id: "ord-1" }),
      change.delete({ id: "ord-2" }),
      ...["a", "b", "c"].map((suffix) =>
        change.upsert({ id: `ord-new-${suffix}`, customer: "inlined", total: 1 })
      ),
    ],
  })
  await trusted.datasets.ingest(invoices, {
    changes: Array.from({ length: 50 }, (_, index) =>
      change.upsert({ id: `inv-${index}`, amount: `${index}.50` })
    ),
  })
  await trusted.datasets.ingest(payroll, { changes: [change.upsert({ id: "emp-1", salary: 1 })] })
}

async function commitAfterPoint(host: SixbHost): Promise<void> {
  await createTestSixb(host).datasets.ingest(orders, {
    changes: [
      change.upsert({ id: `ord-late-${randomUUID()}`, customer: "after the point", total: 0 }),
    ],
  })
}

async function sorted(rows: AsyncIterable<DatasetRow>): Promise<string[]> {
  const lines: string[] = []
  for await (const row of rows) lines.push(JSON.stringify(row))
  return lines.sort()
}

/** Every file under a directory, by path relative to it. */
async function listFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => [])
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(directory.length + 1))
    .sort()
}
