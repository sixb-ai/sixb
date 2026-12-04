import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { LocalBlobStorage } from "@sixb/blob-local"
import { RedisBroker } from "@sixb/broker-redis"
import {
  can,
  col,
  defineDataset,
  defineGroup,
  defineObjectType,
  defineRole,
  InMemoryBlobStorage,
  InMemoryLakeStorage,
  InMemoryQueues,
  project,
  prop,
  resolveAuthorizationContext,
  SixbHost,
} from "@sixb/core"
import { BRANCH_STATUS_PATH } from "@sixb/core/internal/branches"
import type { Storage } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { DuckLakeStorage } from "@sixb/ducklake"
import { PostgresStorage } from "@sixb/pg"
import { LocalSandboxFactory } from "@sixb/sandboxes-local"
import { BranchWorker } from "../src"

// Production on PostgreSQL, a DuckLake lake on a PostgreSQL catalog, files in a folder and Redis,
// its repository a git origin on this machine, and the branch run for real: cloned in a local
// sandbox, its own `sixb dev` started with production's values, on the branch each of production's
// providers made of its data. Deleting the git branch drops all of it: the schema and its role,
// the lake's catalog copy and files, and the files' folder.

const projectId = "shop"
const NAME = "feature/invoices"
const READY_MS = 120_000

const Order = defineObjectType({
  id: "order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true }), prop("total", "integer")],
})
const Payslip = defineObjectType({
  id: "payslip",
  name: "Payslip",
  properties: [prop("id", "string", { required: true, primary: true })],
})
const Shipment = defineObjectType({
  id: "shipment",
  name: "Shipment",
  properties: [prop("id", "string", { required: true, primary: true }), prop("weight", "integer")],
})
/** Past the 10 rows DuckLake inlines in its catalog: a write of this size is a file. */
const SALES = 20
const sales = defineDataset("sales", {
  schema: [col("id", "string"), col("total", "float64")],
})
const staff = defineRole("staff", {
  grantedTo: [defineGroup("staff")],
  grants: [can.view(Order), can.view(Shipment), can.manage(project.source)],
})

/** The project's configuration; on the branch, a shipment's weight became text. */
const config = (weight: "integer" | "string") => `import { RedisBroker } from "@sixb/broker-redis"
import { LocalBlobStorage } from "@sixb/blob-local"
import {
  can, col, createSixb, defineDataset, defineGroup, defineObjectType, defineRole, project, prop,
  InMemoryQueues,
} from "@sixb/core"
import { DuckLakeStorage } from "@sixb/ducklake"
import { PostgresStorage } from "@sixb/pg"

const Order = defineObjectType({
  id: "order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true }), prop("total", "integer")],
})
const Payslip = defineObjectType({
  id: "payslip",
  name: "Payslip",
  properties: [prop("id", "string", { required: true, primary: true })],
})
const Shipment = defineObjectType({
  id: "shipment",
  name: "Shipment",
  properties: [prop("id", "string", { required: true, primary: true }), prop("weight", "${weight}")],
})
const sales = defineDataset("sales", {
  schema: [col("id", "string"), col("total", "float64")],
})
// The branch runs as its creator, under its own code's grants.
const staff = defineGroup("staff")
const roles = [
  defineRole("staff", {
    grantedTo: [staff],
    grants: [can.view(Order), can.view(Shipment), can.manage(project.source)],
  }),
]

// Production's own providers, from production's values: a branch opens them on itself.
export default createSixb({
  id: "shop",
  ontologies: [Order, Payslip, Shipment],
  datasets: [sales],
  groups: [staff],
  roles,
  broker: new RedisBroker({ connection: { url: process.env.REDIS_URL } }),
  storage: new PostgresStorage({
    connectionString: process.env.DATABASE_URL,
    schemaName: "shop_prod",
  }),
  lakeStorage: new DuckLakeStorage({
    catalog: {
      type: "postgres",
      host: "127.0.0.1",
      port: Number(process.env.LAKE_CATALOG_PORT),
      database: "postgres",
      user: "postgres",
      password: process.env.LAKE_CATALOG_PASSWORD,
      metadataSchema: "shop_lake",
    },
    dataPath: process.env.LAKE_DATA,
  }),
  blobStorage: new LocalBlobStorage({ basePath: process.env.FILES_PATH }),
  queues: new InMemoryQueues(),
})
`

let directory: string
let origin: string
let production: SixbHost
let storage: PostgresStorage
let lake: DuckLakeStorage
let files: LocalBlobStorage
let worker: BranchWorker
/** Production's values, which its runtime and its branches' runtimes start with. */
let productionValues: Record<string, string>
let invoice: string

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await Bun.$`git ${args}`.cwd(cwd).quiet()).stdout.toString().trim()
}

const commit = (cwd: string, message: string) =>
  git(
    cwd,
    "-c",
    "user.email=e2e@sixb.test",
    "-c",
    "user.name=e2e",
    "commit",
    "--quiet",
    "-m",
    message
  )

/**
 * The project's packages: this package's own, and the repository's project CLI as its `sixb`,
 * which the branch's `sixb dev` runs. Linked by path, since the worker depends on no CLI.
 */
async function installDependencies(): Promise<string> {
  const own = resolve(import.meta.dir, "../node_modules")
  const cli = resolve(import.meta.dir, "../../sixb")
  const modules = join(directory, "deps", "node_modules")
  await mkdir(join(modules, ".bin"), { recursive: true })
  await mkdir(join(modules, "@sixb"), { recursive: true })

  // `@sixb` is a real folder here, so the CLI joins it without writing into this package's own.
  for (const entry of await readdir(own)) {
    if (entry !== ".bin" && entry !== "@sixb") await symlink(join(own, entry), join(modules, entry))
  }
  for (const entry of await readdir(join(own, "@sixb"))) {
    await symlink(join(own, "@sixb", entry), join(modules, "@sixb", entry))
  }

  await symlink(cli, join(modules, "@sixb", "sixb"))
  await symlink(join(cli, "src/index.ts"), join(modules, ".bin", "sixb"))
  return modules
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "sixb-hosted-branch-"))
  origin = join(directory, "origin.git")
  const work = join(directory, "work")

  // The project, with this repo's packages as its dependencies, on `main` and on the branch.
  await git(directory, "init", "--quiet", "--bare", "--initial-branch=main", origin)
  await git(directory, "clone", "--quiet", origin, work)
  await writeFile(join(work, "sixb.config.ts"), config("integer"))
  await symlink(await installDependencies(), join(work, "node_modules"))
  await writeFile(join(work, ".gitignore"), ".sixb/\n")
  await git(work, "add", "-A")
  await commit(work, "project")
  await git(work, "push", "--quiet", "origin", "main")

  await git(work, "checkout", "--quiet", "-b", NAME)
  await writeFile(join(work, "sixb.config.ts"), config("string"))
  await git(work, "add", "-A")
  await commit(work, "shipments weigh in text")
  await git(work, "push", "--quiet", "origin", NAME)

  productionValues = {
    DATABASE_URL: process.env.DATABASE_URL!,
    REDIS_URL: process.env.REDIS_URL!,
    LAKE_CATALOG_PORT: new URL(process.env.DATABASE_URL!).port,
    LAKE_CATALOG_PASSWORD: "test",
    LAKE_DATA: join(directory, "lake", "data"),
    FILES_PATH: join(directory, "files"),
  }
  await mkdir(productionValues.LAKE_DATA!, { recursive: true })

  storage = new PostgresStorage({
    connectionString: process.env.DATABASE_URL,
    schemaName: "shop_prod",
  })
  lake = new DuckLakeStorage({
    catalog: {
      type: "postgres",
      host: "127.0.0.1",
      port: Number(productionValues.LAKE_CATALOG_PORT),
      database: "postgres",
      user: "postgres",
      password: "test",
      metadataSchema: "shop_lake",
    },
    dataPath: productionValues.LAKE_DATA,
  })
  files = new LocalBlobStorage({ basePath: productionValues.FILES_PATH })
  production = new SixbHost({
    id: projectId,
    ontology: [Order, Payslip, Shipment],
    datasets: [sales],
    groups: [defineGroup("staff")],
    roles: [staff],
    source: { repository: origin },
    sandboxes: new LocalSandboxFactory({ isolation: "none" }),
    storage,
    broker: new RedisBroker({ connection: { url: process.env.REDIS_URL } }),
    lakeStorage: lake,
    blobStorage: files,
    queues: new InMemoryQueues(),
  })
  for (const migrator of storage.migrators) await migrator.migrate()

  await storage.auth.users.create({ projectId, id: "usr_bo", email: "bo@example.com" })
  await storage.auth.groupMemberships.upsert({
    projectId,
    userId: "usr_bo",
    groupId: "staff",
    source: "manual",
  })
  const trusted = createTestSixb(production)
  await trusted.objects(Order).upsert({ properties: { id: "ord-1", total: 120 } })
  await trusted.objects(Order).upsert({ properties: { id: "ord-2", total: 80 } })
  await trusted.objects(Payslip).upsert({ properties: { id: "pay-1" } })
  await trusted.objects(Shipment).upsert({ properties: { id: "shp-1", weight: 3 } })

  // Production's lake and files: a dataset of sales, and an uploaded invoice.
  await lake.createDataset(sales)
  await writeSales(lake, "s")
  invoice = (await files.put({ body: new TextEncoder().encode("invoice"), fileName: "inv.txt" }))
    .blobId

  // The values production started with, which the branch's runtime starts with.
  worker = new BranchWorker(production, { productionEnv: async () => productionValues })
  await worker.start()
}, 120_000)

afterAll(async () => {
  await worker?.stop()
  await lake?.close()
  await storage?.dropSchema()
  await storage?.close()
  await rm(directory, { recursive: true, force: true })
}, 60_000)

const bo = () =>
  createTestSixb(production, {
    authorization: resolveAuthorizationContext({
      principal: { type: "user", id: "usr_bo" },
      groupIds: ["staff"],
      roles: production.definitions.security.listResolvedRoles(),
    }),
  })

const row = () => storage.hostedBranches.get({ projectId, name: NAME })

async function writeSales(target: DuckLakeStorage, prefix: string): Promise<void> {
  const write = await target.beginWrite({ dataset: sales, mode: "snapshot" })
  await write.writeRows(
    Array.from({ length: SALES }, (_, index) => ({ id: `${prefix}-${index + 1}`, total: index }))
  )
  await write.commit()
}

async function countRows(target: DuckLakeStorage): Promise<number> {
  let count = 0
  for await (const _ of target.readRows({ datasetId: sales.id })) count += 1
  return count
}

/** The files under a folder, or none when it does not exist. */
async function filesUnder(path: string): Promise<readonly string[]> {
  const entries = await readdir(path, { recursive: true, withFileTypes: true }).catch(() => [])
  return entries.filter((entry) => entry.isFile()).map((entry) => entry.name)
}

/** Production's database: what it holds of branches, schemas and roles alike. */
async function branchSchemasAndRoles(): Promise<readonly string[]> {
  const sql = new Bun.SQL(process.env.DATABASE_URL!, { max: 1 })
  try {
    const rows = (await sql.unsafe(
      `SELECT nspname AS name FROM pg_namespace
        WHERE nspname LIKE 'shop_prod_branch_%' OR nspname LIKE 'shop_lake_branch_%'
       UNION ALL
       SELECT rolname FROM pg_roles WHERE rolname LIKE 'sixb_branch_%'`
    )) as { name: string }[]
    return rows.map((row) => row.name)
  } finally {
    await sql.close()
  }
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = READY_MS) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`Timed out; last: ${JSON.stringify(value)}`)
    await Bun.sleep(250)
  }
}

/** What the page the sign-in link opens posts: the link's one-time code, on the branch's origin. */
function postCode(url: string): Promise<Response> {
  const link = new URL(url)
  return fetch(new URL(link.pathname, link.origin), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code: link.searchParams.get("code") ?? "" }),
    redirect: "manual",
  })
}

const cookiesOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ")

/** Bo signed into the branch, as "Open branch" in production does: the cookies the branch set. */
async function signedIn(): Promise<string> {
  const { url } = await bo().branches.signIn(NAME)
  return cookiesOf(await postCode(url))
}

/** What the branch's own API answers Bo, through its front, on the branch's own session. */
async function branchOrders(): Promise<readonly string[]> {
  const branch = (await row())!
  const response = await fetch(new URL("/api/objects?objectTypeId=order&limit=50", branch.url!), {
    headers: { cookie: await signedIn() },
  })
  const body = (await response.json()) as { objects: { primaryId: string }[] }
  return body.objects.map((object) => object.primaryId).sort()
}

describe("a branch production runs", () => {
  test(
    "serves the git branch's code on a copy of production's data",
    async () => {
      await bo().branches.create(NAME)
      await bo().branches.start(NAME)

      const ready = await until(
        row,
        (branch) => branch?.state === "ready" || branch?.state === "failed"
      )

      expect(ready?.error).toBeNull()
      expect(ready).toMatchObject({ state: "ready", notices: [] })
      expect(ready?.data?.takenAt).toBeInstanceOf(Date)
      expect(await branchOrders()).toEqual(["ord-1", "ord-2"])

      // The lake and the files were branched too: the branch reads production's sales and invoice.
      expect(await lake.branches?.list()).toEqual([NAME])
      expect(await files.branches.list()).toEqual([NAME])
      const branchLake = (await lake.branches!.open(NAME)) as DuckLakeStorage
      expect(await countRows(branchLake)).toBe(SALES)
      await branchLake.close()
      expect(await (await files.branches.open(NAME)).stat(invoice)).not.toBeNull()

      // Without a session of the branch's, nobody reads it; only production reads its status.
      const anonymous = await fetch(new URL("/api/objects?objectTypeId=order", ready!.url!))
      expect(anonymous.status).toBe(401)
      const status = await fetch(new URL(BRANCH_STATUS_PATH, ready!.url!))
      expect(status.status).toBe(401)
    },
    READY_MS + 10_000
  )

  test(
    "signs Bo in through production, on the branch's own origin, and counts his use",
    async () => {
      const before = (await row())!
      const { url } = await bo().branches.signIn(NAME)
      expect(new URL(url).origin).toBe(new URL(before.url!).origin)

      // Opening the link spends nothing: its page posts the code.
      expect((await fetch(url)).status).toBe(200)
      const cookie = cookiesOf(await postCode(url))
      const session = (await (
        await fetch(new URL("/api/auth/session", before.url!), { headers: { cookie } })
      ).json()) as { user?: { id: string } }
      expect(session.user?.id).toBe("usr_bo")

      // A code is good once.
      expect((await postCode(url)).status).toBe(400)

      // Live updates and agent streams reach the page: its sockets sign in with its session.
      for (const channel of ["events", "agents"]) {
        const socket = new WebSocket(`${before.url!.replace(/^http/, "ws")}/ws/${channel}`, {
          headers: { cookie, origin: new URL(before.url!).origin },
        } as never)
        const first = await new Promise<string>((resolve, reject) => {
          socket.addEventListener("message", (event) => resolve(String(event.data)))
          socket.addEventListener("close", (event) => reject(new Error(`closed ${event.code}`)))
        })
        socket.close()
        expect(JSON.parse(first)).toMatchObject({ type: "connected", channel })
      }

      // Real traffic on the branch's origin keeps it up: the worker reads it from the front.
      const seen = await until(row, (branch) => branch!.lastSeenAt > before.lastSeenAt)
      expect(seen?.lastSeenAt.getTime()).toBeGreaterThan(before.lastSeenAt.getTime())
    },
    READY_MS
  )

  test(
    "reloads the code a push brings, and keeps its data",
    async () => {
      const before = (await row())!
      const work = join(directory, "push")
      await git(directory, "clone", "--quiet", "--branch", NAME, origin, work)
      await writeFile(join(work, "sixb.config.ts"), `${config("string")}\n// Invoices come next.\n`)
      await git(work, "add", "-A")
      await commit(work, "push")
      await git(work, "push", "--quiet", "origin", NAME)
      const pushed = await git(work, "rev-parse", "HEAD")

      // The worker's mirror sees the commit, the branch pulls it, its runtime restarts on it.
      const pulled = await until(
        row,
        (branch) => branch?.commit === pushed && branch.state === "ready"
      )

      expect(pulled?.remoteCommit).toBe(pushed)
      expect(pulled?.data?.takenAt).toEqual(before.data?.takenAt)
      expect(await branchOrders()).toEqual(["ord-1", "ord-2"])
    },
    READY_MS
  )

  test(
    "takes a new copy on refresh, and drops what the branch wrote",
    async () => {
      const before = (await row())!
      expect(await branchOrders()).toEqual(["ord-1", "ord-2"])

      // The branch writes an order of its own; production gets a new one meanwhile. Through the
      // storage opened on the branch: the test's stand-in for the branch's own writes.
      const branches = (storage as Storage).branches
      if (!branches) throw new Error("Production's storage cannot be branched.")
      const namespace = await branches.open(NAME)
      const onBranch = new SixbHost({
        id: projectId,
        ontology: [Order, Payslip, Shipment],
        storage: namespace,
        broker: new RedisBroker({ connection: { url: process.env.REDIS_URL } }),
        lakeStorage: new InMemoryLakeStorage(),
        blobStorage: new InMemoryBlobStorage(),
        queues: new InMemoryQueues(),
      })
      await createTestSixb(onBranch)
        .objects(Order)
        .upsert({ properties: { id: "ord-branch", total: 1 } })
      await namespace.close?.()
      expect(await branchOrders()).toEqual(["ord-1", "ord-2", "ord-branch"])
      await createTestSixb(production)
        .objects(Order)
        .upsert({ properties: { id: "ord-3", total: 10 } })

      await bo().branches.refresh(NAME)
      await until(
        row,
        (branch) => (branch?.data?.takenAt.getTime() ?? 0) > (before.data?.takenAt.getTime() ?? 0)
      )
      await until(row, (branch) => branch?.state === "ready")

      expect(await until(branchOrders, (ids) => ids.length === 3)).toEqual([
        "ord-1",
        "ord-2",
        "ord-3",
      ])
    },
    READY_MS
  )

  test(
    "drops its sandbox and its data once its git branch is deleted",
    async () => {
      const branch = (await row())!

      // The branch writes a lake file and an uploaded file of its own; production's stay as they are.
      const branchLake = (await lake.branches!.open(NAME)) as DuckLakeStorage
      await writeSales(branchLake, "b")
      await branchLake.close()
      await (await files.branches.open(NAME)).put({ body: new TextEncoder().encode("draft") })
      const lakeBranches = `${productionValues.LAKE_DATA}-branches`
      const filesBranches = `${productionValues.FILES_PATH}-branches`
      expect(await filesUnder(lakeBranches)).not.toEqual([])
      expect(await filesUnder(filesBranches)).not.toEqual([])
      expect(await branchSchemasAndRoles()).toHaveLength(3)

      await git(origin, "branch", "--quiet", "-D", NAME)
      await until(row, (current) => current === null)

      expect(await (storage as Storage).branches?.list()).toEqual([])
      expect(await lake.branches?.list()).toEqual([])
      expect(await files.branches.list()).toEqual([])
      expect(await branchSchemasAndRoles()).toEqual([])
      expect(await filesUnder(lakeBranches)).toEqual([])
      expect(await filesUnder(filesBranches)).toEqual([])
      expect(await fetch(branch.url!).catch(() => null)).toBeNull()

      // Production's data is as it was.
      expect(await countRows(lake)).toBe(SALES)
      expect(await files.stat(invoice)).not.toBeNull()
    },
    READY_MS
  )
})
