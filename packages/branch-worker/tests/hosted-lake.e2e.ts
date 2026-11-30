import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import {
  can,
  change,
  col,
  defineDataset,
  defineGroup,
  defineMarking,
  defineObjectType,
  defineRole,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryQueues,
  InMemoryStorage,
  project,
  prop,
  resolveAuthorizationContext,
  SixbHost,
} from "@sixb/core"
import { copyForBranch, HOSTED_BRANCH_COPY, readBranchCopy } from "@sixb/core/internal/branches"
import { putOnBranch } from "@sixb/core/internal/runtime"
import type { DatasetRow } from "@sixb/core/lake-storage"
import type { Storage } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { DuckLakeStorage } from "@sixb/ducklake"
import { PostgresStorage } from "@sixb/pg"
import { LocalSandboxFactory } from "@sixb/sandboxes-local"
import { SixbServer } from "@sixb/server"
import { SQL } from "bun"
import { installExtensions } from "../../../storage/ducklake/tests/install-extensions"
import { hostedBranchFromProduction, loadedCopyOf } from "../../sixb/src/lib/branch-from-production"
import { copyIntoSandbox } from "../src/copy"

// A hosted branch's lake, end to end: production on PostgreSQL with a DuckLake lake on the same
// instance and its API served for real; the branch's copy delivered into a local sandbox as the
// worker delivers it; then loaded as the branch's own `sixb dev` loads it, on the database and
// role production made for it, reading production's datasets and writing its own through
// production's routes.

const projectId = "lakeshop"
const NAME = "feature/forecast"
// Under the CI guard's 120 s stall: a slow run fails here, named, rather than as a stall.
const LAKE_TEST_MS = 90_000
const SETUP_MS = 110_000

const financial = defineMarking("financial")
const Customer = defineObjectType({
  id: "customer",
  name: "Customer",
  properties: [prop("id", "string", { required: true, primary: true })],
})
const orders = defineDataset("erp.orders", {
  schema: [col("id", "string"), col("customer", "string"), col("total", "float64")],
  primaryKey: "id",
})
// Bo may view invoices but not read their amounts: the copy holds them all the same, since
// copying takes a grant that trusts him with all of production's data.
const invoices = defineDataset("erp.invoices", {
  schema: [col("id", "string"), col("amount", "decimal", { markings: [financial] })],
  primaryKey: "id",
})
const staff = defineGroup("staff")
const staffRole = defineRole("staff", {
  grantedTo: [staff],
  grants: [can.view(Customer), can.view(orders), can.view(invoices), can.manage(project.source)],
})
const definitions = {
  id: projectId,
  ontology: [Customer],
  datasets: [orders, invoices],
  markings: [financial],
  groups: [staff],
  roles: [staffRole],
  auth: { id: "test", kind: "dev" as const },
}

const id = randomUUID().replaceAll("-", "").slice(0, 12)
const storageSchema = `lakeshop_${id}`
const lakeSchema = `lakeshop_lake_${id}`

let directory: string
let dataPath: string
let admin: SQL
let storage: PostgresStorage
let lake: DuckLakeStorage
let production: SixbHost
let server: SixbServer
let apiUrl: string

beforeAll(async () => {
  await installExtensions()
  directory = await mkdtemp(join(tmpdir(), "sixb-hosted-lake-"))
  dataPath = join(directory, "production")

  // Production hosts branches only on a database closed to PUBLIC.
  admin = new SQL({ url: `${process.env.DATABASE_URL}`, max: 1 })
  await admin`REVOKE CONNECT ON DATABASE postgres FROM PUBLIC`
  await admin`GRANT CONNECT ON DATABASE postgres TO postgres`

  storage = new PostgresStorage({
    connectionString: process.env.DATABASE_URL,
    schemaName: storageSchema,
  })
  const database = new URL(`${process.env.DATABASE_URL}`)
  lake = new DuckLakeStorage({
    catalog: {
      type: "postgres",
      host: database.hostname,
      port: Number(database.port),
      database: database.pathname.slice(1),
      user: decodeURIComponent(database.username),
      password: decodeURIComponent(database.password),
      metadataSchema: lakeSchema,
    },
    dataPath,
  })
  production = new SixbHost({
    ...definitions,
    source: { repository: join(directory, "origin.git") },
    storage,
    lakeStorage: lake,
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
  })
  for (const migrator of storage.migrators) await migrator.migrate()

  server = new SixbServer({
    host: production,
    hostname: "127.0.0.1",
    port: 0,
    quiet: true,
    browser: { publicOrigin: "http://api.localhost", allowedOrigins: ["http://app.localhost"] },
    ontologyMaintenance: false,
  })
  await server.start()
  apiUrl = `http://127.0.0.1:${server.getPort()}`

  await storage.auth.users.create({ projectId, id: "usr_bo", email: "bo@example.com" })
  await storage.auth.groupMemberships.upsert({
    projectId,
    userId: "usr_bo",
    groupId: staff.id,
    source: "manual",
  })
  const trusted = createTestSixb(production)
  await trusted.objects(Customer).upsert({ properties: { id: "cus-1" } })
  await trusted.datasets.ingest(orders, {
    changes: Array.from({ length: 2_000 }, (_, index) =>
      change.upsert({ id: `ord-${index}`, customer: `customer-${index % 25}`, total: index })
    ),
  })
  await trusted.datasets.ingest(invoices, {
    changes: Array.from({ length: 20 }, (_, index) =>
      change.upsert({ id: `inv-${index}`, amount: `${index}.50` })
    ),
  })
}, SETUP_MS)

// Each step on its own: one that fails leaves the next to run. A role or database left behind
// would break the other e2e file's count of the instance's branches on a reused container.
afterAll(async () => {
  const steps: (() => Promise<unknown> | undefined)[] = [
    async () => {
      const branch = await storage?.hostedBranches.get({ projectId, name: NAME })
      if (branch) await storage.dropHostedBranch(branch.namespace)
    },
    () => server?.stop({ timeoutMs: 0 }),
    () => lake?.close(),
    () => storage?.dropSchema(),
    () => storage?.close(),
    () => admin?.unsafe(`DROP SCHEMA IF EXISTS "${lakeSchema}" CASCADE`),
    () => admin?.close(),
    () => (directory ? rm(directory, { recursive: true, force: true }) : undefined),
  ]
  for (const step of steps) await Promise.resolve().then(step).catch(console.error)
}, 60_000)

/** What a test opened, closed after it even when it timed out and never reached its own end. */
const cleanups: (() => Promise<unknown> | unknown)[] = []

afterEach(async () => {
  setSystemTime()
  for (const cleanup of cleanups.splice(0).reverse()) {
    await Promise.resolve().then(cleanup).catch(console.error)
  }
})

const bo = () =>
  resolveAuthorizationContext({
    principal: { type: "user", id: "usr_bo" },
    groupIds: [staff.id],
    roles: production.definitions.security.listResolvedRoles(),
  })

/** The project as the branch's own `sixb dev` loads it: its own dev providers, on the branch. */
function branchProject(root: string): SixbHost {
  return new SixbHost(
    putOnBranch(
      {
        ...definitions,
        storage: new InMemoryStorage(),
        // Never opened: the branch's lake is `openBranch` on it, with production's slice.
        lakeStorage: new DuckLakeStorage({
          catalog: { type: "duckdb", path: join(root, "dev.ducklake") },
          dataPath: join(root, "dev-lake"),
        }),
        broker: new InMemoryBroker(),
        blobStorage: new InMemoryBlobStorage(),
        queues: new InMemoryQueues(),
      },
      { name: NAME, dataFrom: "production" }
    )
  )
}

/** The branch's lake, as `hostedBranchFromProduction` opened it. */
function branchLakeOf(host: SixbHost): DuckLakeStorage {
  const opened = host.lakeStorage
  if (!(opened instanceof DuckLakeStorage)) throw new Error("The branch has no DuckLake lake.")
  return opened
}

/** Every request a branch sends production's API, and what it answered. */
function recordProductionRequests() {
  const seen: { readonly method: string; readonly path: string; readonly status: number }[] = []
  const realFetch = globalThis.fetch
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (
    ...args: Parameters<typeof fetch>
  ) => {
    const [input, init] = args
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method = (input instanceof Request ? input.method : init?.method) ?? "GET"
    const response = await realFetch(...args)
    if (url.origin === apiUrl) seen.push({ method, path: url.pathname, status: response.status })
    return response
  }) as typeof fetch)
  cleanups.push(() => spy.mockRestore())

  return {
    seen,
    tokens: () => seen.filter((request) => request.path === "/api/branches/lake-token"),
  }
}

async function sorted(rows: AsyncIterable<DatasetRow>): Promise<string[]> {
  const lines: string[] = []
  for await (const row of rows) lines.push(JSON.stringify(row))
  return lines.sort()
}

/** Every file under a directory, by path relative to it. */
async function listFiles(root: string): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => [])
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort()
}

/** What production writes beside a checkout: the copy, whole, and what it came from. */
async function deliverCopy(root: string): Promise<{ readonly sliceId: string }> {
  const parts: Uint8Array[] = []
  for await (const part of copyForBranch(production, {
    person: bo(),
    branch: NAME,
    directory,
  })) {
    parts.push(part)
  }

  const branches = join(root, ".sixb", "branches")
  await mkdir(branches, { recursive: true, mode: 0o700 })
  const spool = join(branches, `${HOSTED_BRANCH_COPY}.copy`)
  await writeFile(spool, Buffer.concat(parts), { mode: 0o600 })
  await writeFile(`${spool}.json`, JSON.stringify({ gitBranch: NAME, apiUrl }), { mode: 0o600 })

  const copy = readBranchCopy(
    (async function* () {
      yield Buffer.concat(parts)
    })()
  )
  for await (const _ of copy.snapshot) {
    // Only the lake part is read here.
  }
  const lakePart = (await copy.rest())?.lake
  if (!lakePart) throw new Error("The copy has no lake part.")
  return { sliceId: lakePart.sliceId }
}

const sliceOf = (sliceId: string) => storage.lakeSlices.get({ projectId, id: sliceId })

describe("a hosted branch's lake", () => {
  // Red checks, each failing this test:
  // - in branch-worker `copy.ts` `copyIntoSandbox`, drop `lakeSlices.markReceived`: the slice has
  //   no `receivedAt`, and an hour on production refuses the branch a new token;
  // - in DuckLake `branch-catalog.ts`, import the slice whatever the schema holds: drop the
  //   `holdsCatalog` early return in `ensureBranchCatalog` and the one in `importSlice`'s `catch`
  //   (either alone still attaches): the second generation finds no slice file;
  // - in DuckLake `production-route.ts` `ProductionRoute.request`, return the first 401 as it is:
  //   the merge after the token expired fails.
  test(
    "reads production's datasets through its slice, and writes its own through production",
    async () => {
      const requests = recordProductionRequests()

      await createTestSixb(production, { authorization: bo() }).branches.open(NAME)
      const branch = (await storage.hostedBranches.get({ projectId, name: NAME }))!

      // The worker's delivery: the branch's database and role made anew, the copy written whole
      // into the sandbox's checkout, the slice then marked received.
      const checkout = join(directory, "sandbox")
      await mkdir(checkout)
      const sandbox = await new LocalSandboxFactory({ isolation: "none" }).create({
        workingDirectory: checkout,
      })
      cleanups.push(() => sandbox.destroy())
      const delivered = await copyIntoSandbox(
        production,
        branch,
        {
          sandbox,
          projectDirectory: sandbox.workingDirectory,
          signal: new AbortController().signal,
          fence: async () => undefined,
        },
        { apiUrl }
      )

      const sliceId = `${delivered?.lakeSliceId}`
      const slice = await sliceOf(sliceId)
      expect(slice?.receivedAt).toBeInstanceOf(Date)
      expect(slice?.versions.map((version) => version.datasetId).sort()).toEqual([
        invoices.id,
        orders.id,
      ])
      const sliced = slice?.versions[0]?.versionId

      // Production goes on after the copy: the branch never sees it.
      await createTestSixb(production).datasets.ingest(orders, {
        changes: [change.upsert({ id: "ord-late", customer: "after the copy", total: 0 })],
      })

      // The branch's runtime, as its role, on the database production made for it.
      const login = await storage.openHostedBranch(branch.namespace)
      const database = { url: login.url, schema: login.schemaName }
      const start = async () => {
        const branchStorage = new PostgresStorage({
          connectionString: login.url,
          schemaName: login.schemaName,
          branch: NAME,
          max: 4,
        })
        let branchLake: DuckLakeStorage | undefined
        let closed: Promise<void> | undefined
        const close = () => {
          closed ??= (async () => {
            await branchLake?.close()
            await branchStorage.close()
          })()
          return closed
        }
        cleanups.push(close)

        const started = await hostedBranchFromProduction({
          host: branchProject(checkout),
          projectRoot: sandbox.workingDirectory,
          storage: branchStorage,
          database,
          hosted: {
            key: "k".repeat(43),
            origin: "https://feature-lake.preview.lakeshop.test",
            productionOrigin: null,
          },
        })
        branchLake = branchLakeOf(started.host as SixbHost)
        return { started, branchLake, close }
      }

      const first = await start()
      expect(first.started).toMatchObject({ copied: true, lake: "in place" })
      expect((await first.branchLake.listDatasets()).map((dataset) => dataset.id).sort()).toEqual([
        invoices.id,
        orders.id,
      ])
      const amounts = await sorted(first.branchLake.readRows({ datasetId: invoices.id }))
      expect(amounts).toEqual(await sorted(lake.readRows({ datasetId: invoices.id })))
      expect(amounts).toHaveLength(20)

      const read = await sorted(first.branchLake.readRows({ datasetId: orders.id }))
      expect(read).toEqual(
        await sorted(lake.readRows({ datasetId: orders.id, versionId: `${sliced}` }))
      )
      expect(read).toHaveLength(2_000)
      expect(read.some((row) => row.includes("after the copy"))).toBe(false)
      expect(
        requests.seen.some((request) => request.path.startsWith("/api/lake/slice-files/"))
      ).toBe(true)
      expect(requests.tokens()).toHaveLength(1)

      // A merge on the branch, as a pipeline's: a version of its own, its files in production's
      // storage under the slice's prefix, and production's own data path as it was.
      const productionFiles = await listFiles(dataPath)
      const productionLatest = (await lake.getLatestVersion(orders.id))?.versionId
      const merge = await first.branchLake.beginMerge({ dataset: orders })
      await merge.writeChanges(
        Array.from({ length: 1_500 }, (_, index) =>
          change.upsert({ id: `branch-${index}`, customer: "on the branch", total: index })
        )
      )
      const committed = await merge.commit()

      expect(committed.version?.versionId).toBe("ducklake:branch:1")
      expect(await listFiles(join(`${dataPath}-branch-files`, sliceId))).not.toEqual([])
      expect(await listFiles(dataPath)).toEqual(productionFiles)
      expect((await lake.getLatestVersion(orders.id))?.versionId).toBe(productionLatest)
      await first.close()

      // The runtime's next generation: no spool, and no slice file either. It attaches the
      // catalog the first one imported, the branch's version in it.
      const branchDirectory = join(sandbox.workingDirectory, ".sixb", "branches", "hosted")
      await rm(join(branchDirectory, "lake-slice.ducklake"))
      const second = await start()
      expect(second.started.copied).toBe(false)
      expect((await second.branchLake.getLatestVersion(orders.id))?.versionId).toBe(
        "ducklake:branch:1"
      )
      const reread = await sorted(second.branchLake.readRows({ datasetId: orders.id }))
      expect(reread.filter((row) => row.includes("on the branch"))).toHaveLength(1_500)
      expect(requests.tokens()).toHaveLength(2)

      // An hour on, its token has expired, and the copy's grace for an unreceived slice is over:
      // production answers 401, the branch renews its token once, and its write goes through.
      const expired = new Date(Date.now() + 61 * 60_000)
      setSystemTime(expired)
      const since = requests.seen.length
      const again = await second.branchLake.beginMerge({ dataset: orders })
      await again.writeChanges(
        Array.from({ length: 1_500 }, (_, index) =>
          change.upsert({ id: `branch-${index}`, customer: "again", total: index })
        )
      )
      expect((await again.commit()).version?.versionId).toBe("ducklake:branch:2")
      expect((await lake.getLatestVersion(orders.id))?.versionId).toBe(productionLatest)
      expect(await listFiles(dataPath)).toEqual(productionFiles)

      const after = requests.seen.slice(since)
      const renewal = after.findIndex((request) => request.path === "/api/branches/lake-token")
      expect(after.filter((request) => request.path === "/api/branches/lake-token")).toEqual([
        { method: "POST", path: "/api/branches/lake-token", status: 200 },
      ])
      expect(
        after
          .slice(0, renewal)
          .some((request) => request.path.startsWith("/api/lake/") && request.status === 401)
      ).toBe(true)
      expect((await sliceOf(sliceId))?.lastTokenExpiresAt?.getTime()).toBeGreaterThan(
        expired.getTime()
      )
    },
    LAKE_TEST_MS
  )

  // Red check: in CLI `branch-from-production.ts` `loadCopy`, drop the `deleteSlice` call from its
  // `catch`: both slices stay live in production, holding its files for two weeks. Drop only the
  // `spooledLake` fallback and the second case alone fails.
  test(
    "releases its slice in production when its copy fails to load, its lake part read or not",
    async () => {
      // The lake part read: the load fails once it wrote the objects, where it keeps the slice.
      const read = join(directory, "failed-after-lake")
      const { sliceId: readSlice } = await deliverCopy(read)
      await writeFile(join(read, ".sixb", "branches", "hosted"), "in the way")
      expect(await sliceOf(readSlice)).not.toBeNull()

      const afterLake = await hostedBranchFromProduction({
        host: branchProject(read),
        projectRoot: read,
        storage: new InMemoryStorage(),
        database: { url: "postgres://branch@db.lakeshop.test/branch", schema: "public" },
        hosted: {
          key: "k".repeat(43),
          origin: "https://feature-lake.preview.lakeshop.test",
          productionOrigin: null,
        },
      }).catch((error: unknown) => error)

      // It failed making the branch's lake folder, after it read the lake part.
      expect(afterLake).toMatchObject({ code: "EEXIST" })
      expect(await sliceOf(readSlice)).toBeNull()
      expect(await loadedCopyOf(read, HOSTED_BRANCH_COPY)).toBeNull()

      // The lake part never reached: the objects' load fails, and the slice is read from the spool.
      const unread = join(directory, "failed-before-lake")
      const { sliceId: unreadSlice } = await deliverCopy(unread)
      expect(await sliceOf(unreadSlice)).not.toBeNull()
      const full: Storage = Object.assign(new InMemoryStorage(), {
        loadSnapshot: async () => {
          throw new Error("The branch's database is full.")
        },
      })

      const beforeLake = await hostedBranchFromProduction({
        host: branchProject(unread),
        projectRoot: unread,
        storage: full,
        database: { url: "postgres://branch@db.lakeshop.test/branch", schema: "public" },
        hosted: {
          key: "k".repeat(43),
          origin: "https://feature-lake.preview.lakeshop.test",
          productionOrigin: null,
        },
      }).catch((error: unknown) => error)

      expect(String(beforeLake)).toContain("The branch's database is full.")
      expect(await sliceOf(unreadSlice)).toBeNull()
      expect(await stat(join(unread, ".sixb", "branches", "hosted.copy")).catch(() => null)).toBe(
        null
      )
    },
    LAKE_TEST_MS
  )
})
