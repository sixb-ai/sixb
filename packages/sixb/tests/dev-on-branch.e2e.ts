import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { LocalBlobStorage } from "@sixb/blob-local"
import { BranchWorker } from "@sixb/branch-worker"
import { updateConfig } from "@sixb/cli"
import {
  type DatasetDefinition,
  InMemoryBroker,
  resolveAuthorizationContext,
  SixbHost,
} from "@sixb/core"
import {
  BRANCH_COPIED_AT_ENV,
  BRANCH_KEY_ENV,
  BRANCH_PUBLIC_ORIGIN_ENV,
  branchNamespaceName,
} from "@sixb/core/internal/branches"
import { ProjectionRunDispatcher } from "@sixb/core/internal/projections"
import { branchModeEnv } from "@sixb/core/internal/runtime"
import { createTestSixb } from "@sixb/core/testing"
import { DuckLakeStorage } from "@sixb/ducklake"
import { PostgresStorage } from "@sixb/pg"
import { ProjectionWorker } from "@sixb/projection-worker"
import { SixbServer } from "@sixb/server"
import { SyncWorker } from "@sixb/sync-worker"

// `sixb dev --branch`, for real: production on PostgreSQL behind TLS, with a DuckLake lake on a
// PostgreSQL catalog, and its branch worker making the copies; then the CLI itself, as developers
// signed in to production run it in their checkouts. The branch's preview is its web server alone,
// started here as its deploy starts it: `deploy-preview.e2e.ts` runs the deploy itself.
// Each computer reads production's values from the project's env source, and opens production's own
// storage on its person's copy: what it serves is read from its local API, what it wrote from
// production's providers, on the copy and off it, and its end from production's rows.
//
// To see what a guard proves, remove it and run this file:
// - `childEnv`'s undefined variables (`dev-on-branch.ts`): the dev process sees SIXB_PROFILE,
//   SIXB_API_TOKEN and SIXB_TOKEN, and the first test fails. (SIXB_API_URL stays unproven: set,
//   it would sign the supervisor itself in elsewhere.)
// - `--no-env-file` in `childEnv` (`dev-on-branch.ts`), or `unset` in `readBranchValues`
//   (`branch-values.ts`): the dev process reads `.env.local`, and the first test fails.
// - `closeSession` in the supervisor's shutdown (`dev-supervisor.ts`): the copy stays open for a
//   minute, and the first test fails at its end.
// - the holder in `copies.open` (core's `copy-execution.ts`), opening the branch's first copy
//   whoever asks: Bo is sent to Ada's, which she runs, and the second test fails.
// - `refresh` in `runDev` (`commands/dev.ts`): Ada's old writes are still there, and the third test
//   fails.
// - the `ended` handler in `openSession` (`dev-supervisor.ts`): a deleted copy leaves `sixb dev`
//   running, and the fourth test fails.
// - the `hint` given to the supervisor (`commands/dev.ts`), or asking it at every restart
//   (`dev-supervisor.ts`): the fifth test fails. That a signed-out `sixb dev` asks production
//   nothing is the unit test's (`dev-on-branch.test.ts`): production would refuse it anyway.
// - `markBranchHere` in `openDevBranch` (`dev-on-branch.ts`), both calls: nothing says where the
//   branch runs here, nor signs its person's programs in, and the first test fails.
// - the 401 renewal in `ApiClient.fetch` (`cli/src/api-client.ts`): the token a refresh
//   ended is sent as it is, and the last test fails after the refresh.
//
// `sixb use` reaches the branch on its preview origin, `https://<namespace>.shop-preview.test`,
// which resolves nowhere: the CLI goes through a proxy here, as a wildcard DNS record would send it,
// to a TLS front with a certificate for the preview domain, which hands each request to the
// preview's web server, as Caddy does beside a deployed one. Production, which runs in this
// process, reaches it through this process's `fetch`.

const COMPOSE_FILE = join(import.meta.dir, "fixtures/branch-postgres/docker-compose.yml")
const COMPOSE_PROJECT = `sixb-dev-on-branch-${process.pid}`
const compose = ["docker", "compose", "-p", COMPOSE_PROJECT, "-f", COMPOSE_FILE]

const repoRoot = resolve(import.meta.dir, "../../..")
const cliEntry = resolve(import.meta.dir, "../src/index.ts")

const projectId = "shop"
const BRANCH = "feature/churn"
const PREVIEW_DOMAIN = "shop-preview.test"
const PREVIEW_HOST = `${branchNamespaceName(BRANCH)}.${PREVIEW_DOMAIN}`
/** Production's sales: past the 10 rows DuckLake inlines, so the branch's own write is a file. */
const SALES = 40

/** Docker, two clones and production's data: minutes on a slow runner. */
const SETUP_MS = 180_000
/** Production makes the copy, then the project starts on it. */
const STARTED_MS = 180_000
const STEP_MS = 60_000

/** What the shop's till asks for, and the tickets it issued so far. */
const TILL_KEY = "till-key"
const issuedTickets = [1, 2, 3]

const cleanups: (() => unknown)[] = []

let directory = ""
let work = ""
/** Bo's own checkout, on his computer. */
let boWork = ""
let lakeData = ""
/** Production's values, as the project's env source gives them. */
let productionValues: Record<string, string> = {}
let apiUrl = ""
let storage: PostgresStorage
let production: SixbHost
let configHome = ""
let boConfigHome = ""
let definitions: Definitions

/** Production's orders, as a trusted caller reads and writes them. */
interface Orders {
  upsert(input: { properties: Record<string, unknown> }): Promise<unknown>
  get(id: string): Promise<{ properties: { status?: string } } | null>
}
const productionOrders = () =>
  createTestSixb(production).objects(definitions.Order as never) as unknown as Orders

interface Definitions {
  readonly Order: { readonly id: string }
  readonly sales: DatasetDefinition
}

// ─── The project ─────────────────────────────────────────────────────────────

/** What the project defines: production and the branch both run it. */
const DEFINITIONS = `import {
  can, col, defineAction, defineConnector, defineDataset, defineGroup, defineObjectType,
  definePipeline, definePipelineStep, defineProjection, defineRole, defineSync, project, prop,
} from "@sixb/core"

export const Order = defineObjectType({
  id: "order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true }), prop("status", "string")],
})

export const ship = defineAction("ship")
  .on(Order)
  .params({})
  .edits(({ objects, subject }) => {
    objects(Order).byId(subject.primaryId).update({ status: "shipped" })
  })

export const sales = defineDataset("sales", {
  schema: [col("id", "string"), col("total", "float64")],
})
// More than DuckLake inlines in its catalog: the branch writes a file of its own.
export const doubled = defineDataset("sales_doubled", {
  schema: [col("id", "string"), col("total", "float64")],
})

const double = definePipelineStep("double")
  .inputs({ sales })
  .output(doubled)
  .sql(({ sales }) => \`SELECT id, total * 2 AS total FROM \${sales}\`)
export const totals = definePipeline("totals").then(double)

// The shop's till, read over HTTP with a key: each run appends the tickets issued since the last.
export const till = defineConnector("till", {
  type: "rest",
  connect: () => ({
    since: async (last: number): Promise<{ id: number }[]> => {
      const response = await fetch(\`\${process.env.TILL_URL}/tickets?since=\${last}\`, {
        headers: { authorization: \`Bearer \${process.env.TILL_KEY}\` },
      })
      if (!response.ok) throw new Error(\`The till answered \${response.status}.\`)
      return response.json()
    },
    shops: () => [{ id: "lyon", brand: "Acme", legal_name: "Acme SARL" }],
  }),
})

// The shops, which a projection makes objects of. The branch's code names them another way.
export const Shop = defineObjectType({
  id: "shop",
  name: "Shop",
  properties: [prop("id", "string", { required: true, primary: true }), prop("name", "string")],
})
export const shops = defineDataset("shops", {
  schema: [col("id", "string"), col("brand", "string"), col("legal_name", "string")],
})
export const importShops = defineSync("import-shops")
  .from(till)
  .read((client) => client.shops())
  .intoDataset(shops)
export const shopObjects = defineProjection("shop-objects", Shop)
  .fromDataset(shops)
  .properties({ id: "id", name: process.env.SIXB_BRANCH ? "legal_name" : "brand" })
export const tickets = defineDataset("tickets", { schema: [col("id", "int64")] })
export const importTickets = defineSync("import-tickets", { mode: "append" })
  .checkpoint<{ last: number }>()
  .from(till)
  .read(async (client, { checkpoint, setCheckpoint }) => {
    const last = checkpoint?.last ?? 0
    const issued = await client.since(last)
    setCheckpoint({ last: issued.at(-1)?.id ?? last })
    return issued
  })
  .intoDataset(tickets)

export const staff = defineGroup("staff")
export const roles = [
  defineRole("staff", {
    grantedTo: [staff],
    grants: [
      can.view(Order),
      can.apply(ship),
      can.view(sales),
      can.view(doubled),
      can.run(totals),
      can.view(tickets),
      can.run(importTickets),
      can.view(Shop),
      can.view(shops),
      can.run(importShops),
      can.manage(project.source),
    ],
  }),
]
`

/**
 * The project's configuration: production's providers where production's values name them, its
 * own local ones otherwise, as plain `sixb dev` runs. A dev process of `sixb dev --branch` writes
 * down what reached it.
 */
const CONFIG = `import { writeFileSync } from "node:fs"
import { LocalBlobStorage } from "@sixb/blob-local"
import { createSixb, InMemoryBlobStorage, InMemoryBroker, InMemoryStorage } from "@sixb/core"
import { DuckLakeStorage } from "@sixb/ducklake"
import { PostgresStorage } from "@sixb/pg"
import {
  doubled, importShops, importTickets, Order, roles, sales, ship, Shop, shopObjects, shops, staff,
  tickets, till, totals,
} from "./definitions"

const env = process.env
if (env.SIXB_BRANCH && env.SIXB_E2E_SEEN) {
  writeFileSync(
    env.SIXB_E2E_SEEN,
    JSON.stringify({
      branch: env.SIXB_BRANCH,
      copy: env.SIXB_BRANCH_COPY ?? null,
      nodeEnv: env.NODE_ENV ?? null,
      databaseUrl: env.DATABASE_URL ?? null,
      user: env.SIXB_BRANCH_USER ?? null,
      argv: process.argv,
      signIn: ["SIXB_API_URL", "SIXB_API_TOKEN", "SIXB_TOKEN", "SIXB_PROFILE"].map(
        (name) => env[name] ?? null
      ),
      model: env.SHOP_MODEL ?? "the code's own",
      modelInAnother: Bun.spawnSync(["bun", "-p", "process.env.SHOP_MODEL ?? null"])
        .stdout.toString()
        .trim(),
    })
  )
}

export default createSixb({
  id: "shop",
  ontologies: [Order, Shop],
  actions: [ship],
  connectors: [till],
  datasets: [sales, doubled, tickets, shops],
  syncs: [importTickets, importShops],
  projections: [shopObjects],
  pipelines: [totals],
  groups: [staff],
  roles,
  storage: env.DATABASE_URL
    ? new PostgresStorage({ connectionString: env.DATABASE_URL, schemaName: "shop_prod" })
    : new InMemoryStorage(),
  lakeStorage: env.LAKE_CATALOG_PORT
    ? new DuckLakeStorage({
        catalog: {
          type: "postgres",
          host: "127.0.0.1",
          port: Number(env.LAKE_CATALOG_PORT),
          database: "shop",
          user: "postgres",
          password: env.LAKE_CATALOG_PASSWORD,
          sslMode: "require",
          metadataSchema: "lake",
        },
        dataPath: env.LAKE_DATA,
      })
    : new DuckLakeStorage({
        catalog: { type: "duckdb", path: ".sixb/lake/catalog.ducklake" },
        dataPath: ".sixb/lake/data",
      }),
  broker: new InMemoryBroker(),
  blobStorage: env.FILES_PATH
    ? new LocalBlobStorage({ basePath: env.FILES_PATH })
    : new InMemoryBlobStorage(),
})
`

/**
 * The project's env source: production's values, as a secrets manager gives them to whoever may read
 * them. Here, a file the test writes.
 */
const ENV_CONFIG = `import { readFileSync } from "node:fs"

export default {
  vars: { DATABASE_URL: "prod", LAKE_CATALOG_PASSWORD: "prod" },
  source: {
    names: async () => [],
    write: async () => {},
    read: async (env) => {
      if (env !== "prod") throw new Error("A branch reads production's values.")
      return JSON.parse(readFileSync(process.env.SIXB_E2E_PRODUCTION_VALUES, "utf8"))
    },
  },
}
`

// ─── The till ────────────────────────────────────────────────────────────────

/** The outside system production's sync reads: only with its key, the tickets after `since`. */
function openTill(): string {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (request.headers.get("authorization") !== `Bearer ${TILL_KEY}`) {
        return new Response(null, { status: 401 })
      }
      const since = Number(new URL(request.url).searchParams.get("since"))
      return Response.json(issuedTickets.filter((id) => id > since).map((id) => ({ id })))
    },
  })
  cleanups.push(() => server.stop(true))
  return server.url.origin
}

const syncProductionTickets = () => syncProduction("import-tickets")

/** Production's own run of a sync, as its sync worker does it. */
async function syncProduction(syncId: string): Promise<void> {
  Object.assign(process.env, { TILL_URL: productionValues.TILL_URL, TILL_KEY })

  const worker = new SyncWorker(production)
  await worker.start()
  try {
    const sixb = createTestSixb(production)
    const { runs } = await sixb.syncs.request({ syncId })
    const run = await until(
      () => sixb.syncs.runs.getById(runs[0]!.runId),
      (current) => current?.finishedAt !== undefined
    )
    expect(run?.status).toBe("succeeded")
  } finally {
    await worker.stop()
  }
}

/** Production's projection of its shops, as its orchestrator asks for it and its worker does it. */
async function projectProductionShops(): Promise<void> {
  const version = await production.lakeStorage.getLatestVersion("shops")
  if (!version) throw new Error("Production has no shops.")

  const { runId } = await new ProjectionRunDispatcher(production).dispatch({
    projectionId: "shop-objects",
    datasetVersion: {
      datasetId: version.datasetId,
      versionId: version.versionId,
      createdAt: version.createdAt.toISOString(),
    },
  })
  const worker = new ProjectionWorker(production)
  await worker.start()
  try {
    const run = await until(
      async () => storage.projectionRuns.getById({ projectId, id: runId }),
      (current) => current?.finishedAt !== undefined
    )
    expect(run?.status).toBe("succeeded")
  } finally {
    await worker.stop()
  }
}

async function productionTickets(): Promise<number[]> {
  const ids: number[] = []
  for await (const row of production.lakeStorage.readRows({ datasetId: "tickets" })) {
    ids.push(Number(row.id))
  }
  return ids.sort((left, right) => left - right)
}

// ─── Setup ───────────────────────────────────────────────────────────────────

async function run(command: readonly string[], cwd = directory): Promise<string> {
  const proc = Bun.spawn([...command], { cwd, stdout: "pipe", stderr: "pipe" })
  const killTimer = setTimeout(() => proc.kill(), SETUP_MS)
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (code !== 0) throw new Error(`${command.join(" ")} failed: ${stderr}`)
    return stdout.trim()
  } finally {
    clearTimeout(killTimer)
  }
}

const git = (cwd: string, ...args: string[]) =>
  run(["git", "-c", "user.email=e2e@sixb.test", "-c", "user.name=e2e", ...args], cwd)

/** The packages the project installs, from this repository: its `sixb`, core, pg, DuckLake and files. */
async function installDependencies(): Promise<string> {
  const modules = join(directory, "deps", "node_modules")
  await mkdir(join(modules, "@sixb"), { recursive: true })
  await mkdir(join(modules, ".bin"), { recursive: true })
  await symlink(join(repoRoot, "packages/sixb"), join(modules, "@sixb", "sixb"))
  for (const [name, path] of [
    ["cli", "packages/cli"],
    ["core", "packages/core"],
    ["pg", "storage/pg"],
    ["ducklake", "storage/ducklake"],
    ["blob-local", "storage/blob-local"],
  ] as const) {
    await symlink(join(repoRoot, path), join(modules, "@sixb", name))
  }
  await symlink("../@sixb/sixb/src/index.ts", join(modules, ".bin", "sixb"))
  return modules
}

/** A free port on loopback, for a server whose origin must be known before it starts. */
async function freePort(): Promise<number> {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const port = listener.port
  listener.stop(true)
  return port
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "sixb-dev-on-branch-"))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))

  // Production's PostgreSQL.
  await run([...compose, "up", "-d", "--wait"])
  cleanups.push(() => run([...compose, "down", "-v", "--remove-orphans"]))
  const port = Number((await run([...compose, "port", "postgres", "5432"])).split(":").at(-1))
  const admin = new Bun.SQL(`postgres://postgres:test@127.0.0.1:${port}/postgres`, { max: 1 })
  await admin.unsafe("CREATE DATABASE shop")
  await admin.close()

  // The project's repository: \`main\`, and the git branch, pushed.
  const origin = join(directory, "origin.git")
  work = join(directory, "work")
  await git(directory, "init", "--quiet", "--bare", "--initial-branch=main", origin)
  await git(directory, "clone", "--quiet", origin, work)
  await writeFile(join(work, "definitions.ts"), DEFINITIONS)
  await writeFile(join(work, "sixb.config.ts"), CONFIG)
  await writeFile(join(work, "sixb.env.ts"), ENV_CONFIG)
  await writeFile(join(work, ".env.local"), "SHOP_MODEL=her dev model\n")
  await writeFile(join(work, ".gitignore"), ".sixb/\n.env.local\n")
  const modules = await installDependencies()
  await symlink(modules, join(work, "node_modules"))
  await git(work, "add", "-A")
  await git(work, "commit", "--quiet", "-m", "project")
  await git(work, "push", "--quiet", "origin", "main")
  await git(work, "checkout", "--quiet", "-b", BRANCH)
  await writeFile(join(work, "sixb.config.ts"), `${CONFIG}\n// Churn comes next.\n`)
  await git(work, "commit", "--quiet", "-am", "churn")
  await git(work, "push", "--quiet", "origin", BRANCH)

  boWork = join(directory, "bo-work")
  await git(directory, "clone", "--quiet", "--branch", BRANCH, origin, boWork)
  await symlink(modules, join(boWork, "node_modules")).catch((error: NodeJS.ErrnoException) => {
    // Committed with the project: the clone brought it.
    if (error.code !== "EEXIST") throw error
  })

  // Production, on the same definitions.
  const project = (await import(join(work, "definitions.ts"))) as Record<string, never>
  definitions = project as unknown as Definitions
  const connection = `postgres://postgres:test@127.0.0.1:${port}/shop?sslmode=require`
  storage = new PostgresStorage({ connectionString: connection, schemaName: "shop_prod", max: 6 })
  cleanups.push(() => storage.close())
  lakeData = join(directory, "lake", "data")
  await mkdir(lakeData, { recursive: true })
  productionValues = {
    DATABASE_URL: connection,
    LAKE_CATALOG_PORT: String(port),
    LAKE_CATALOG_PASSWORD: "test",
    LAKE_DATA: lakeData,
    FILES_PATH: join(directory, "files"),
    // As a server of its own says it: no branch is served there.
    SIXB_PUBLIC_ORIGIN: "https://shop.example.com",
    TILL_URL: openTill(),
    TILL_KEY,
  }
  await writeFile(join(directory, "production-values.json"), JSON.stringify(productionValues))

  const apiPort = await freePort()
  apiUrl = `http://127.0.0.1:${apiPort}`
  production = new SixbHost({
    id: projectId,
    ontology: [project.Order, project.Shop],
    actions: [project.ship],
    connectors: [project.till],
    datasets: [project.sales, project.doubled, project.tickets, project.shops],
    syncs: [project.importTickets, project.importShops],
    projections: [project.shopObjects],
    pipelines: [project.totals],
    groups: [project.staff],
    roles: project.roles,
    source: { repository: origin },
    previewDomain: PREVIEW_DOMAIN,
    storage,
    lakeStorage: new DuckLakeStorage({
      catalog: {
        type: "postgres",
        host: "127.0.0.1",
        port,
        database: "shop",
        user: "postgres",
        password: "test",
        sslMode: "require",
        metadataSchema: "lake",
      },
      dataPath: lakeData,
    }),
    broker: new InMemoryBroker(),
    blobStorage: new LocalBlobStorage({ basePath: join(directory, "files") }),
    auth: { id: "test", kind: "dev" },
  })
  for (const migrator of storage.migrators) await migrator.migrate()

  // Ada manages the project's code; Bo too, on another computer.
  for (const [id, name] of [
    ["usr_ada", "Ada"],
    ["usr_bo", "Bo"],
  ] as const) {
    await storage.auth.users.create({
      projectId,
      id,
      email: `${id}@shop.test`,
      displayName: name,
    })
    await storage.auth.groupMemberships.upsert({
      projectId,
      userId: id,
      groupId: "staff",
      source: "manual",
    })
  }

  // Production's data: two orders, and a dataset of sales.
  await productionOrders().upsert({ properties: { id: "ord-1" } })
  await productionOrders().upsert({ properties: { id: "ord-2" } })
  await production.lakeStorage.createDataset(definitions.sales)
  const write = await production.lakeStorage.beginWrite({
    dataset: definitions.sales,
    mode: "snapshot",
  })
  await write.writeRows(
    Array.from({ length: SALES }, (_, index) => ({ id: `s-${index + 1}`, total: index + 1 }))
  )
  await write.commit()
  // The last run finds nothing new, as most do.
  await syncProductionTickets()
  await syncProductionTickets()
  await syncProduction("import-shops")
  await projectProductionShops()

  const server = new SixbServer({
    host: production,
    hostname: "127.0.0.1",
    port: apiPort,
    quiet: true,
    browser: { publicOrigin: apiUrl, allowedOrigins: ["http://localhost:3000"] },
  })
  await server.start()
  cleanups.push(() => server.stop({ timeoutMs: 0 }))

  const worker = new BranchWorker(production)
  await worker.start()
  cleanups.push(() => worker.stop())

  routePreviewOrigin()
  configHome = await signedInHome("usr_ada")
  boConfigHome = await signedInHome("usr_bo")
}, SETUP_MS)

/** The CLI's config of someone who signed in with `sixb login`, as the device flow leaves it. */
async function signedInHome(userId: string): Promise<string> {
  const { session, tokens } = production.auth.prepareBearerSession({
    userId,
    clientName: "sixb CLI",
    now: new Date(),
  })
  await storage.auth.sessions.create(session)

  const home = join(directory, `config-${userId}`)
  await updateConfig(
    () => ({
      version: 1,
      currentProfile: "shop",
      profiles: {
        shop: {
          apiUrl,
          projectId,
          session: {
            accessToken: tokens.accessToken,
            refreshToken: tokens.refreshToken,
            accessExpiresAt: "2099-01-01T00:00:00.000Z",
          },
        },
      },
    }),
    { env: { XDG_CONFIG_HOME: home } }
  )
  return home
}

afterAll(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
}, SETUP_MS)

// ─── The developer's `sixb dev --branch` ────────────────────────────────────

interface DevProcess {
  readonly apiUrl: string
  /** The CLI config it runs with, where it leaves its token for `sixb use`. */
  readonly configHome: string
  /** Where its dev process writes down what reached it. */
  readonly seenFile: string
  readonly output: () => string
  /** Waits for a line of output matching `pattern`, at most `ms`. */
  line(pattern: RegExp, ms?: number): Promise<string>
  /** Sends `signal`, if any, then waits for the exit, at most `ms`: killed past it. */
  stop(signal: NodeJS.Signals | null, ms?: number): Promise<number>
  readonly exited: Promise<number>
  /** The branch CLI token its person's programs reach its local API with, once read. */
  token?: string
}

/** Whose computer a command runs on: their checkout, and the profile they signed in with. */
interface Computer {
  readonly work: string
  readonly configHome: string
}
const adas = (): Computer => ({ work, configHome })
const bos = (): Computer => ({ work: boWork, configHome: boConfigHome })

/** `sixb dev --branch` in a developer's checkout, Ada's by default, once it serves. */
async function devOnBranch(args: string[] = [], on = adas()): Promise<DevProcess> {
  const dev = await sixbDev(["--branch", ...args], {}, on)
  cleanups.push(() => dev.stop("SIGINT"))

  await dev.line(/\[SixbDev\] Ready/, STARTED_MS)
  return dev
}

/** `sixb dev` in a developer's checkout, with `args`, signed in to production with their profile. */
async function sixbDev(
  args: string[],
  env: Record<string, string> = {},
  on = adas()
): Promise<DevProcess> {
  // One web role serves the app and the API on this port.
  const port = await freePort()
  const seenFile = join(directory, `seen-${port}.json`)
  const lines: string[] = []
  const waiters = new Set<() => void>()
  const proc = Bun.spawn(["bun", cliEntry, "dev", ...args, "--port", String(port)], {
    cwd: on.work,
    env: {
      ...process.env,
      CI: "1",
      NO_COLOR: "1",
      XDG_CONFIG_HOME: on.configHome,
      SIXB_API_URL: "",
      // What must never reach a dev process: the profile it signs in with, and a token.
      SIXB_PROFILE: "shop",
      SIXB_API_TOKEN: "sixb_pat_must_not_reach_the_branch",
      SIXB_TOKEN: "sixb_pat_nor_this_one",
      SIXB_E2E_SEEN: seenFile,
      SIXB_E2E_PRODUCTION_VALUES: join(directory, "production-values.json"),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  // Whatever happens to the test, the process goes with it.
  const killTimer = setTimeout(() => proc.kill("SIGKILL"), STARTED_MS + 4 * STEP_MS)
  cleanups.push(() => {
    clearTimeout(killTimer)
    proc.kill("SIGKILL")
  })

  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder()
    let buffered = ""
    for await (const chunk of stream) {
      buffered += decoder.decode(chunk, { stream: true })
      const parts = buffered.split("\n")
      buffered = parts.pop() ?? ""
      lines.push(...parts)
      for (const wake of waiters) wake()
    }
  }
  void collect(proc.stdout)
  void collect(proc.stderr)
  const exited = proc.exited.then((code) => {
    clearTimeout(killTimer)
    for (const wake of waiters) wake()
    return code
  })

  return {
    apiUrl: `http://127.0.0.1:${port}`,
    configHome: on.configHome,
    seenFile,
    output: () => lines.join("\n"),
    exited,
    line(pattern, ms = STEP_MS) {
      return new Promise((resolve, reject) => {
        const check = () => {
          const found = lines.find((line) => pattern.test(line))
          if (found !== undefined) return done(() => resolve(found))
          if (proc.exitCode !== null) {
            return done(() =>
              reject(
                new Error(
                  `sixb dev exited (${proc.exitCode}) before ${pattern}:\n${lines.join("\n")}`
                )
              )
            )
          }
        }
        const timer = setTimeout(
          () =>
            done(() => reject(new Error(`No ${pattern} within ${ms} ms:\n${lines.join("\n")}`))),
          ms
        )
        const done = (settle: () => void) => {
          clearTimeout(timer)
          waiters.delete(check)
          settle()
        }
        waiters.add(check)
        check()
      })
    },
    async stop(signal, ms = STEP_MS) {
      if (signal) proc.kill(signal)
      const timer = setTimeout(() => proc.kill("SIGKILL"), ms)
      try {
        return await exited
      } finally {
        clearTimeout(timer)
      }
    },
  }
}

/** Reads `read` until `done` holds, every 250 ms, at most `ms`: a process boundary, not a sleep. */
async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = STEP_MS) {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (Date.now() > deadline) throw new Error(`Timed out; last: ${JSON.stringify(value)}`)
    await Bun.sleep(250)
  }
}

/** The copy a person runs the branch on, or its preview's: null for none. */
async function copyOf(holder: "usr_ada" | "usr_bo" | "preview") {
  const copies = await storage.hostedBranches.listCopies({ projectId, branch: BRANCH })
  return (
    copies.find(({ holder: found }) =>
      found.kind === "person" ? found.userId === holder : found.kind === holder
    ) ?? null
  )
}

/** Production's branches, as someone who manages the project's code asks for them. */
const branchesAs = (userId: "usr_ada" | "usr_bo") =>
  createTestSixb(production, {
    authorization: resolveAuthorizationContext({
      principal: { type: "user", id: userId },
      groupIds: ["staff"],
      roles: production.definitions.security.listResolvedRoles(),
    }),
  }).branches

/** What reached a dev process of `dev`: its branch, its values, its argv. */
async function seenBy(dev: DevProcess) {
  return JSON.parse(await readFile(dev.seenFile, "utf8")) as {
    branch: string
    copy: string | null
    nodeEnv: string | null
    databaseUrl: string | null
    argv: string[]
    signIn: (string | null)[]
    model: string
    modelInAnother: string
  }
}

/**
 * The branch CLI token `sixb dev --branch` signed its person in with, through the branch's
 * handover, and left for `sixb use` beside their profile: how their own programs reach its local API.
 */
async function signedIn(dev: DevProcess): Promise<string> {
  if (dev.token) return dev.token

  const directory = join(dev.configHome, "sixb", "branches-here")
  const port = new URL(dev.apiUrl).port
  const token = await until(
    async () => {
      for (const file of await readdir(directory).catch(() => [])) {
        const here = JSON.parse(await readFile(join(directory, file), "utf8")) as {
          apiOrigin: string
          token?: { value: string }
        }
        if (new URL(here.apiOrigin).port === port && here.token) return here.token.value
      }
      return null
    },
    (value) => value !== null
  )
  dev.token = token ?? undefined
  return token ?? ""
}

/** A runtime of the branch, as its person's programs reach it: a computer's, or the preview's. */
interface Reached {
  readonly apiUrl: string
  readonly headers: () => Promise<Record<string, string>>
}

/** The runtime `dev` serves, as the person who runs it, signed in through its handover. */
const here = (dev: DevProcess): Reached => ({
  apiUrl: dev.apiUrl,
  headers: async () => ({ authorization: `Bearer ${await signedIn(dev)}` }),
})

/** The branch's preview, as Ada signs a program into it. */
async function preview(): Promise<Reached> {
  const { origin, code } = await branchesAs("usr_ada").signInCli(BRANCH)

  const response = await fetch(new URL("/api/branch-handover/token", origin), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, clientName: "e2e" }),
  })
  const { token } = (await response.json()) as { token: string }
  return { apiUrl: origin, headers: async () => ({ authorization: `Bearer ${token}` }) }
}

/** `path` on a runtime of the branch. */
async function ask<T>(on: Reached, path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(new URL(path, on.apiUrl), {
    ...init,
    headers: { "content-type": "application/json", ...(await on.headers()) },
  })
  const body = await response.json()
  if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(body)}`)
  return body as T
}

const orders = async (on: Reached) =>
  (
    await ask<{ objects: { primaryId: string; properties: { status?: string } }[] }>(
      on,
      "/api/objects?objectTypeId=order&limit=50"
    )
  ).objects
    .map((object) => `${object.primaryId}:${object.properties.status ?? "-"}`)
    .sort()

const shipOrder = (on: Reached, primaryId: string) =>
  ask(on, "/api/actions/ship", {
    method: "POST",
    body: JSON.stringify({ subject: { kind: "object", objectTypeId: "order", primaryId } }),
  })

// ─── The preview ─────────────────────────────────────────────────────────────

/** Where the preview's web server listens, and how to end it. Null while none is deployed. */
let deployedPreview: { readonly port: number; stop(): Promise<void> } | null = null

/** A request for the preview's origin, at its web server, as Caddy hands it on. */
function toPreview(request: Request, send = fetch): Promise<Response> {
  if (!deployedPreview) return Promise.resolve(new Response(null, { status: 502 }))

  const { pathname, search } = new URL(request.url)
  const headers = new Headers(request.headers)
  headers.set("host", PREVIEW_HOST)
  return send(`http://127.0.0.1:${deployedPreview.port}${pathname}${search}`, {
    method: request.method,
    headers,
    body: request.body,
    redirect: "manual",
  })
}

/** Sends this process's own requests for the preview's origin to its web server. */
function routePreviewOrigin(): void {
  const real = globalThis.fetch
  const routed = (...args: Parameters<typeof fetch>) => {
    const url = new URL(args[0] instanceof Request ? args[0].url : String(args[0]))
    return url.hostname === PREVIEW_HOST ? toPreview(new Request(...args), real) : real(...args)
  }
  globalThis.fetch = Object.assign(routed, real)
  cleanups.push(() => {
    globalThis.fetch = real
  })
}

/**
 * Deploys the branch's preview as `sixb deploy --preview` does: it asks production for its copy,
 * runs the branch's code on it with production's values, then says so.
 */
async function deployPreview(): Promise<void> {
  const { previews } = branchesAs("usr_ada")
  await previews.create(BRANCH)
  const answer = await until(
    () => previews.open(BRANCH),
    ({ status }) => status === "open",
    STARTED_MS
  )
  if (answer.status !== "open") throw new Error("The preview's copy did not open.")
  const { copy, login, key, takenAt } = answer.opened

  // The API alone, which no build comes before.
  const origin = `https://${PREVIEW_HOST}`
  const args = ["serve", "web", "--api-only", "--no-migrate", "--public-origin", origin]

  const port = await freePort()
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    CI: "1",
    NO_COLOR: "1",
    ...productionValues,
    ...branchModeEnv({ branch: { name: BRANCH, copy }, login }),
    [BRANCH_KEY_ENV]: key,
    [BRANCH_COPIED_AT_ENV]: takenAt.toISOString(),
    [BRANCH_PUBLIC_ORIGIN_ENV]: origin,
  }
  const log = join(directory, `preview-${port}.log`)
  const proc = Bun.spawn(["bun", cliEntry, ...args, "--port", String(port)], {
    cwd: work,
    env,
    stdout: Bun.file(log),
    stderr: Bun.file(log),
  })
  const stop = async () => {
    deployedPreview = null
    proc.kill("SIGKILL")
    await proc.exited
  }
  cleanups.push(stop)

  await until(
    async () => {
      if (proc.exitCode !== null) throw new Error(await readFile(log, "utf8"))
      return (await fetch(`http://127.0.0.1:${port}/ready`).catch(() => null))?.ok ?? false
    },
    (ready) => ready
  )
  deployedPreview = { port, stop }
  await previews.deployed(BRANCH, { commit: await git(work, "rev-parse", "HEAD") })
}

/** Takes the preview down, its copy with it, as `sixb deploy --destroy-preview` does. */
async function destroyPreview(): Promise<void> {
  await deployedPreview?.stop()
  await branchesAs("usr_ada").previews.close(BRANCH)
}

/**
 * `*.shop-preview.test` as a wildcard record and Caddy serve it: a certificate in front of the
 * preview's web server. What the CLI needs to reach it: a proxy and the certificate's CA.
 */
async function previewDomain(): Promise<Record<string, string>> {
  const certificates = join(directory, "preview-tls")
  await mkdir(certificates, { recursive: true })
  const key =
    "-newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -pkeyopt ec_param_enc:named_curve -nodes"
  await run(
    [
      "openssl",
      ...`req -x509 ${key} -keyout ca.key -out ca.pem -days 2 -subj /CN=preview-ca`.split(" "),
    ],
    certificates
  )
  await run(
    ["openssl", ...`req ${key} -keyout leaf.key -out leaf.csr -subj /CN=preview`.split(" ")],
    certificates
  )
  await writeFile(join(certificates, "leaf.ext"), `subjectAltName=DNS:*.${PREVIEW_DOMAIN}\n`)
  await run(
    [
      "openssl",
      ..."x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -set_serial 1 -days 2 -extfile leaf.ext -out leaf.pem".split(
        " "
      ),
    ],
    certificates
  )

  const front = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    tls: {
      cert: Bun.file(join(certificates, "leaf.pem")),
      key: Bun.file(join(certificates, "leaf.key")),
    },
    fetch: (request) => toPreview(request),
  })
  cleanups.push(() => front.stop(true))

  // The record itself: whatever name the CLI asks for, its connection goes to the front.
  const proxy = Bun.listen<{ upstream?: Promise<Bun.Socket<undefined>> }>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(socket) {
        socket.data = {}
      },
      async data(socket, chunk) {
        if (socket.data.upstream) {
          ;(await socket.data.upstream).write(chunk)
          return
        }
        if (!new TextDecoder().decode(chunk).startsWith("CONNECT ")) return void socket.end()

        socket.data.upstream = Bun.connect({
          hostname: "127.0.0.1",
          port: front.port as number,
          socket: {
            data: (_upstream, bytes) => void socket.write(bytes),
            close: () => void socket.end(),
            error: () => void socket.end(),
          },
        })
        await socket.data.upstream
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      },
      close(socket) {
        void socket.data.upstream?.then((upstream) => upstream.end())
      },
    },
  })
  cleanups.push(() => proxy.stop(true))

  return {
    HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
    NO_PROXY: "127.0.0.1,localhost",
    NODE_EXTRA_CA_CERTS: join(certificates, "ca.pem"),
  }
}

/** A `sixb` command in Ada's checkout, signed in to production with her profile. */
async function sixb(args: readonly string[], env: Record<string, string>) {
  const proc = Bun.spawn(["bun", cliEntry, ...args], {
    cwd: work,
    env: {
      ...process.env,
      CI: "1",
      NO_COLOR: "1",
      XDG_CONFIG_HOME: configHome,
      SIXB_API_URL: "",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const killTimer = setTimeout(() => proc.kill("SIGKILL"), STEP_MS)
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { code, stdout, stderr }
  } finally {
    clearTimeout(killTimer)
  }
}

/** `sixb objects list --type order`, as `id:status`, and where it said it went. */
async function listedOrders(env: Record<string, string>) {
  const listed = await sixb(["objects", "list", "--type", "order"], env)
  if (listed.code !== 0) {
    return { orders: null, went: listed.stderr.trim(), stderr: listed.stderr }
  }
  const { objects } = JSON.parse(listed.stdout) as {
    objects: { primaryId: string; properties: { status?: string } }[]
  }
  return {
    orders: objects
      .map((object) => `${object.primaryId}:${object.properties.status ?? "-"}`)
      .sort(),
    went: listed.stderr.trim(),
    stderr: listed.stderr,
  }
}

// ─── The tests ───────────────────────────────────────────────────────────────

describe("sixb dev --branch", () => {
  test(
    "runs local code on production's providers opened on Ada's own copy, as Ada, on this computer only",
    async () => {
      const dev = await devOnBranch()
      const ada = here(dev)

      // What Ada reads in her terminal: her copy, and how old it is.
      expect(dev.output()).toMatch(
        /▰ feature\/churn · production's data from (just now|\d+ min ago)/
      )

      // `sixb dev --branch` made her a copy of her own, and nothing else: no preview.
      const copy = await copyOf("usr_ada")
      expect(copy?.name).toMatch(/^feature\/churn@[0-9a-f]{8}$/)
      expect(copy?.runtime).toMatchObject({ userId: "usr_ada", endedAt: null })
      expect(await copyOf("preview")).toBeNull()

      // Its dev process runs the branch as production runs, with production's values in memory and
      // its copy's own login: none on its command line, none of production's sign-in.
      const seen = await seenBy(dev)
      expect(seen).toMatchObject({
        branch: BRANCH,
        copy: copy?.name,
        nodeEnv: "production",
        databaseUrl: productionValues.DATABASE_URL,
        user: copy?.login?.user,
      })
      expect(seen.signIn).toEqual([null, null, null, null])
      // Her `.env.local` is `sixb dev`'s: the branch runs without what only it sets, as a deployed
      // preview does, and so does what it starts.
      expect(seen).toMatchObject({ model: "the code's own", modelInAnother: "null" })
      expect(seen.argv.join(" ")).not.toContain("sixb_")
      expect(seen.argv.join(" ")).not.toContain("postgres://")
      expect(await readdir(work)).not.toContain(".env")

      // Nobody is let in without a session: Ada signs in through the branch's handover, as herself.
      const anonymous = await fetch(new URL("/api/objects?objectTypeId=order", dev.apiUrl))
      expect(anonymous.status).toBe(401)
      expect(await ask(ada, "/api/auth/session")).toMatchObject({
        authenticated: true,
        user: { id: "usr_ada" },
      })

      // Her copy: production's orders, read from production's storage.
      expect(await orders(ada)).toEqual(["ord-1:-", "ord-2:-"])

      // A write lands on it, never on production's data.
      await shipOrder(ada, "ord-1")
      expect(await orders(ada)).toEqual(["ord-1:shipped", "ord-2:-"])
      expect((await productionOrders().get("ord-1"))?.properties.status).toBeUndefined()

      // A pipeline reads the copy's dataset, and writes the copy's own.
      const { runId } = await ask<{ runId: string }>(ada, "/api/pipelines/totals/runs", {
        method: "POST",
      })
      await until(
        () => ask<{ run: { status: string } }>(ada, `/api/pipeline-runs/${runId}`),
        (body) => body.run.status === "succeeded" || body.run.status === "failed"
      ).then((body) => expect(body.run.status).toBe("succeeded"))
      const rows = await ask<{ rows: { id: string; total: number }[] }>(
        ada,
        `/api/datasets/sales_doubled/rows?limit=${SALES * 2}`
      )
      expect(rows.rows).toHaveLength(SALES)
      expect(rows.rows.reduce((sum, sale) => sum + sale.total, 0)).toBe(SALES * (SALES + 1))
      expect(await production.lakeStorage.getLatestVersion("sales_doubled")).toBeNull()

      // Nobody else may reach it: a name other than this computer's is refused, Ada's token or not.
      const elsewhere = await fetch(new URL("/api/objects?objectTypeId=order", dev.apiUrl), {
        headers: { host: "dev.shop.test", authorization: `Bearer ${await signedIn(dev)}` },
      })
      expect(elsewhere.status).toBe(403)

      // Ada stops: her copy is closed, and keeps its data.
      expect(await dev.stop("SIGINT")).toBe(0)
      expect(dev.output()).toContain(
        "[SixbDev] Your copy of feature/churn stays next to production: run `sixb dev --branch feature/churn` to go on with it."
      )
      expect(await copyOf("usr_ada")).toMatchObject({ name: copy?.name, runtime: null })
    },
    SETUP_MS + STARTED_MS * 2
  )

  test(
    "runs beside the branch's preview and Bo's own run, none of them seeing the others' writes",
    async () => {
      // Three runtimes of one branch at once: Ada's computer, Bo's, and the project's server.
      const [adasDev, bosDev] = await Promise.all([
        devOnBranch(),
        devOnBranch([], bos()),
        deployPreview(),
      ])

      const [ada, bo, previewed] = [here(adasDev), here(bosDev), await preview()]
      const names = await Promise.all(
        (["usr_ada", "usr_bo", "preview"] as const).map(async (of) => (await copyOf(of))?.name)
      )
      expect(new Set(names).size).toBe(3)
      expect([(await seenBy(adasDev)).copy, (await seenBy(bosDev)).copy]).toEqual([
        names[0] ?? null,
        names[1] ?? null,
      ])

      // Ada's copy kept what she wrote last time. The others are production's, not hers.
      expect(await orders(ada)).toEqual(["ord-1:shipped", "ord-2:-"])
      expect(await orders(bo)).toEqual(["ord-1:-", "ord-2:-"])
      expect(await orders(previewed)).toEqual(["ord-1:-", "ord-2:-"])

      // Each writes, the three still running, and reads its own writes only.
      await shipOrder(bo, "ord-2")
      await shipOrder(previewed, "ord-1")
      await shipOrder(previewed, "ord-2")

      expect(await orders(ada)).toEqual(["ord-1:shipped", "ord-2:-"])
      expect(await orders(bo)).toEqual(["ord-1:-", "ord-2:shipped"])
      expect(await orders(previewed)).toEqual(["ord-1:shipped", "ord-2:shipped"])
      for (const id of ["ord-1", "ord-2"]) {
        expect((await productionOrders().get(id))?.properties.status).toBeUndefined()
      }

      // Bo stops; Ada's run and the preview go on.
      expect(await bosDev.stop("SIGINT")).toBe(0)
      expect(await orders(ada)).toEqual(["ord-1:shipped", "ord-2:-"])
      expect((await copyOf("usr_ada"))?.runtime?.endedAt).toBeNull()
      expect(await orders(previewed)).toEqual(["ord-1:shipped", "ord-2:shipped"])
      expect(await adasDev.stop("SIGINT")).toBe(0)
    },
    STARTED_MS * 3 + STEP_MS
  )

  // The projection reads what production's sync wrote. Reproduce: drop `isCopied` from
  // `findProducerExecution` (core, `projections/run-dispatch.ts`): the shop keeps the name
  // production's projection gave it, and only the logs say why.
  test(
    "runs a projection its code changes again, on production's dataset",
    async () => {
      const dev = await devOnBranch()
      const nameOnBranch = async () =>
        (
          await ask<{ objects: { properties: { name?: string } }[] }>(
            here(dev),
            "/api/objects?objectTypeId=shop&limit=5"
          )
        ).objects[0]?.properties.name

      expect(await until(nameOnBranch, (name) => name === "Acme SARL")).toBe("Acme SARL")

      const inProduction = await storage.objects.getByPrimaryId({
        projectId,
        objectTypeId: "shop",
        primaryId: "lyon",
      })
      expect(inProduction?.properties.name).toBe("Acme")
      expect(await dev.stop("SIGINT")).toBe(0)
    },
    STARTED_MS + STEP_MS * 2
  )

  // Reproduce: leave `sync_runs` out of the copy (`copySyncRuns`, `storage/pg/src/branches/copy.ts`),
  // and the branch reads tickets 1 to 3 again.
  test(
    "runs a sync by hand, which reads its source on from where production stopped",
    async () => {
      const dev = await devOnBranch()
      const ada = here(dev)
      const tickets = async () =>
        (await ask<{ rows: { id: number }[] }>(ada, "/api/datasets/tickets/rows?limit=50")).rows
          .map((row) => Number(row.id))
          .sort((left, right) => left - right)
      const syncTickets = async () => {
        const { runs } = await ask<{ runs: { runId: string }[] }>(
          ada,
          "/api/syncs/import-tickets/runs",
          { method: "POST", body: "{}" }
        )
        const history = await until(
          () =>
            ask<{ runs: { id: string; status: string; rowsRead?: number }[] }>(
              ada,
              "/api/sync-runs?syncId=import-tickets"
            ),
          ({ runs: [last] }) =>
            last?.id === runs[0]!.runId && (last.status === "succeeded" || last.status === "failed")
        )
        return history.runs[0]
      }
      expect(await tickets()).toEqual([1, 2, 3])

      // The till issues two more: the branch reads those alone, then nothing more.
      issuedTickets.push(4, 5)
      expect(await syncTickets()).toMatchObject({ status: "succeeded", rowsRead: 2 })
      expect(await syncTickets()).toMatchObject({ status: "succeeded", rowsRead: 0 })
      expect(await tickets()).toEqual([1, 2, 3, 4, 5])

      // Production has not run since, and reads them itself.
      expect(await productionTickets()).toEqual([1, 2, 3])
      await syncProductionTickets()
      expect(await productionTickets()).toEqual([1, 2, 3, 4, 5])
      expect(await dev.stop("SIGINT")).toBe(0)
    },
    STARTED_MS + STEP_MS * 3
  )

  test(
    "takes production's data again with --refresh, for its person alone",
    async () => {
      const before = await copyOf("usr_ada")
      const bosCopy = await copyOf("usr_bo")

      const dev = await devOnBranch(["--refresh"])

      expect(await orders(here(dev))).toEqual(["ord-1:-", "ord-2:-"])
      expect((await copyOf("usr_ada"))?.takenAt?.getTime()).toBeGreaterThan(
        before?.takenAt?.getTime() ?? Number.POSITIVE_INFINITY
      )
      expect((await copyOf("usr_bo"))?.takenAt).toEqual(bosCopy?.takenAt)
      expect(await dev.stop("SIGINT")).toBe(0)
    },
    STARTED_MS + STEP_MS
  )

  test(
    "is refused while its copy is open on another computer, and stops once the copy is deleted",
    async () => {
      // Ada left it running on her other computer.
      const elsewhere = await branchesAs("usr_ada").copies.open(BRANCH, { machine: "ada-studio" })
      if (elsewhere.status !== "open") throw new Error("Ada's copy did not open.")

      const refused = await sixbDev(["--branch"])
      cleanups.push(() => refused.stop("SIGINT"))
      expect(await refused.stop(null)).toBe(1)
      expect(refused.output()).toMatch(
        /Ada runs 'feature\/churn' on ada-studio, started just now\./
      )
      expect(refused.output()).toContain("Stop `sixb dev --branch` there, then run this again.")

      const { copy, runtime } = elsewhere.opened
      await branchesAs("usr_ada").copies.close({ copy, runtime })

      const dev = await devOnBranch()

      // Bo, who manages branches too, deletes her copy.
      await branchesAs("usr_bo").copies.delete(copy)

      // At its next word, Ada's `sixb dev` stops, and its last lines say why. The copy's data stays
      // until it has: its dev process loses no connection under it, and says no error.
      await dev.line(/no longer runs on its copy/)
      expect(await dev.stop(null)).toBe(1)
      const lines = dev.output().split("\n")
      expect(lines.filter((line) => /^\s+at |error|unhandled/i.test(line))).toEqual([])
      expect(lines.slice(-2)).toEqual([
        "[SixbDev] This runtime no longer runs on its copy of production: it was deleted.",
        "[SixbDev] Run `sixb dev --branch feature/churn` again to go on.",
      ])

      // It left, so production drops the copy at once. Bo's and the preview's stay.
      await until(
        () => copyOf("usr_ada"),
        (left) => left === null
      )
      expect(await copyOf("usr_bo")).not.toBeNull()
      expect(await copyOf("preview")).not.toBeNull()
    },
    STARTED_MS * 2 + 2 * STEP_MS
  )

  test(
    "plain sixb dev stays on local data, and says once that this git branch is next to production",
    async () => {
      // The project's own lake, which plain `sixb dev` runs on.
      await mkdir(join(work, ".sixb", "lake", "data"), { recursive: true })
      const dev = await sixbDev([])
      cleanups.push(() => dev.stop("SIGINT"))

      expect(await dev.line(/is next to production too/)).toBe(
        "[SixbDev] This git branch is next to production too: sixb dev --branch runs your code on a copy of its data, yours alone."
      )
      await dev.line(/\[SixbDev\] Ready/)

      // A restart asks production nothing again.
      await writeFile(join(work, "restart.ts"), "export const restarted = true\n")
      await until(
        async () => dev.output().match(/\[SixbDev\] Ready/g)?.length ?? 0,
        (readies) => readies >= 2
      )
      expect(await dev.stop("SIGINT")).toBe(0)
      expect(dev.output().match(/is next to production too/g)).toHaveLength(1)

      // Its dev processes ran on the project's own providers: no branch reached them.
      expect(await stat(dev.seenFile).catch(() => null)).toBeNull()
      await rm(join(work, "restart.ts"))
    },
    2 * STEP_MS
  )

  test(
    "plain sixb dev says nothing of production when not signed in",
    async () => {
      const signedOut = join(directory, "signed-out")
      await mkdir(signedOut, { recursive: true })
      const dev = await sixbDev([], { XDG_CONFIG_HOME: signedOut, SIXB_PROFILE: "" })
      cleanups.push(() => dev.stop("SIGINT"))

      await dev.line(/\[SixbDev\] Ready/)
      expect(await dev.stop("SIGINT")).toBe(0)
      expect(dev.output()).not.toContain("is next to production too")
    },
    2 * STEP_MS
  )

  test(
    "sends sixb objects to the branch's preview, or to this computer while it runs the branch, until sixb use production",
    async () => {
      // Its preview is deployed since the second test, which shipped both orders there.
      const env = await previewDomain()
      const onPreview = ["ord-1:shipped", "ord-2:shipped"]
      const onProduction = ["ord-1:-", "ord-2:-"]

      // On production until told otherwise.
      expect(await listedOrders(env)).toMatchObject({ orders: onProduction, went: "" })

      const chose = await sixb(["use", BRANCH, "--json"], env)
      expect(JSON.parse(chose.stdout)).toMatchObject({
        using: "branch",
        branch: BRANCH,
        reached: "origin",
        url: `https://${PREVIEW_HOST}`,
      })
      // The branch's token, kept on Ada's profile, in her file alone.
      const config = await readFile(join(configHome, "sixb", "config.json"), "utf8")
      expect((await stat(join(configHome, "sixb", "config.json"))).mode & 0o777).toBe(0o600)
      const kept = JSON.parse(config).profiles.shop.branch
      expect(kept.token.value).toStartWith("sixb_at_")

      // What the preview wrote: the marker on stderr, the JSON untouched.
      expect(await listedOrders(env)).toMatchObject({ orders: onPreview, went: `→ ${BRANCH}` })

      // Ada runs it here: the same command reaches her own runtime and her own copy, new since hers
      // was deleted. Ready comes once `sixb use` is signed in here, so a command right after it
      // gets in. Guard check: log Ready before `session.serving` settles (`dev-supervisor.ts`):
      // this command gets a 401.
      const dev = await devOnBranch()
      expect(JSON.parse((await sixb(["use", "--json"], env)).stdout)).toMatchObject({
        branch: BRANCH,
        reached: "here",
        url: dev.apiUrl,
      })
      expect(await listedOrders(env)).toMatchObject({
        orders: onProduction,
        went: `→ ${BRANCH} · this computer`,
      })

      // `sixb preview` opens the one people share all the same. `--local` asks this computer's run,
      // which has no app to open: the project has no `app/`.
      const shared = await sixb(["preview", BRANCH, "--json"], env)
      expect(new URL(JSON.parse(shared.stdout).url).host).toBe(PREVIEW_HOST)
      const locally = await sixb(["preview", BRANCH, "--local", "--json"], env)
      expect(locally.stderr).toContain("no app of the branch serves on this computer yet")

      // Stopped here, commands reach the preview again, which ran all along.
      expect(await dev.stop("SIGINT")).toBe(0)
      expect(await listedOrders(env)).toMatchObject({ orders: onPreview, went: `→ ${BRANCH}` })

      // Deployed again on a new copy, the old token gone with the old one. The command signs in again
      // on its own, and reads the new copy.
      await destroyPreview()
      await deployPreview()
      const refreshed = await listedOrders(env)
      expect(refreshed).toMatchObject({ orders: onProduction, went: `→ ${BRANCH}` })
      const renewed = JSON.parse(await readFile(join(configHome, "sixb", "config.json"), "utf8"))
        .profiles.shop.branch
      expect(renewed.token.value).not.toBe(kept.token.value)

      // Back to production, which took an order since.
      await productionOrders().upsert({ properties: { id: "ord-3" } })
      const back = await sixb(["use", "production", "--json"], env)
      expect(JSON.parse(back.stdout)).toEqual({ using: "production", profile: "shop" })
      expect(await listedOrders(env)).toMatchObject({
        orders: [...onProduction, "ord-3:-"],
        went: "",
      })
    },
    SETUP_MS + STARTED_MS * 5
  )
})
