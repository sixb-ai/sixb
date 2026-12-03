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
  InMemoryQueues,
  resolveAuthorizationContext,
  SixbHost,
} from "@sixb/core"
import { createTestSixb } from "@sixb/core/testing"
import { DuckLakeStorage } from "@sixb/ducklake"
import { PostgresStorage } from "@sixb/pg"
import { LocalSandboxFactory } from "@sixb/sandboxes-local"
import { SixbServer } from "@sixb/server"

// `sixb dev --branch`, for real: production on PostgreSQL behind TLS, with a DuckLake lake on a
// PostgreSQL catalog, its branch worker running the git branch in a local sandbox; then the CLI
// itself, as a developer signed in to production runs it in their checkout. The developer's
// computer reads production's values from the project's env source, and opens production's own
// storage on the branch: what it serves is read from its local API, what it wrote from production's
// providers, on the branch and off it, and the hand-back from production's row and its sandbox.
//
// To see what a guard proves, remove it and run this file:
// - `childEnv`'s blanked variables (`dev-on-branch.ts`): the dev process sees SIXB_PROFILE,
//   SIXB_API_TOKEN and SIXB_TOKEN, and the first test fails. (SIXB_API_URL stays unproven: set,
//   it would sign the supervisor itself in elsewhere.)
// - `closeSession` in the supervisor's shutdown (`dev-supervisor.ts`): the lease stays until it
//   lapses, and the first test fails at its hand-back.
// - the `ended` handler in `openSession` (`dev-supervisor.ts`): a takeover leaves `sixb dev`
//   running beside the computer that took the branch, and the second test fails.
// - the hold in `branchOutput.write` (`branch-output.ts`): what the dev process says as it stops
//   reaches the screen before the takeover's sentence, and the second test fails.
// - `pushWatch` (`dev-on-branch.ts`) saying each commit once: the push is said at every renewal,
//   and the first test fails.
// - the `hint` given to the supervisor (`commands/dev.ts`), or asking it at every restart
//   (`dev-supervisor.ts`): the third test fails. That a signed-out `sixb dev` asks production
//   nothing is the unit test's (`dev-on-branch.test.ts`): production would refuse it anyway.

const COMPOSE_FILE = join(import.meta.dir, "fixtures/branch-postgres/docker-compose.yml")
const COMPOSE_PROJECT = `sixb-dev-on-branch-${process.pid}`
const compose = ["docker", "compose", "-p", COMPOSE_PROJECT, "-f", COMPOSE_FILE]

const repoRoot = resolve(import.meta.dir, "../../..")
const cliEntry = resolve(import.meta.dir, "../src/index.ts")

const projectId = "shop"
const BRANCH = "feature/churn"
const PREVIEW_DOMAIN = "shop-preview.test"
/** Production's sales: past the 10 rows DuckLake inlines, so the branch's own write is a file. */
const SALES = 40

/** Docker, the clone, the copy and two starts of the project: minutes on a slow runner. */
const SETUP_MS = 180_000
/** The sandbox clones and starts before the laptop may attach. */
const ATTACHED_MS = 180_000
const STEP_MS = 60_000

const cleanups: (() => unknown)[] = []

let directory = ""
let work = ""
let lakeData = ""
/** Production's values, as its env source gives them to Ada and its worker to the sandbox. */
let productionValues: Record<string, string> = {}
let apiUrl = ""
let storage: PostgresStorage
let production: SixbHost
let configHome = ""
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
  can, col, defineAction, defineDataset, defineGroup, defineObjectType, definePipeline,
  definePipelineStep, defineRole, project, prop,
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
import { createSixb, InMemoryBlobStorage, InMemoryBroker, InMemoryQueues, InMemoryStorage } from "@sixb/core"
import { DuckLakeStorage } from "@sixb/ducklake"
import { PostgresStorage } from "@sixb/pg"
import { doubled, Order, roles, sales, ship, staff, totals } from "./definitions"

const env = process.env
if (env.SIXB_BRANCH && env.SIXB_E2E_SEEN) {
  writeFileSync(
    env.SIXB_E2E_SEEN,
    JSON.stringify({
      branch: env.SIXB_BRANCH,
      nodeEnv: env.NODE_ENV ?? null,
      databaseUrl: env.DATABASE_URL ?? null,
      argv: process.argv,
      signIn: ["SIXB_API_URL", "SIXB_API_TOKEN", "SIXB_TOKEN", "SIXB_PROFILE"].map(
        (name) => env[name] ?? null
      ),
    })
  )
}

export default createSixb({
  id: "shop",
  ontologies: [Order],
  actions: [ship],
  datasets: [sales, doubled],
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
  queues: new InMemoryQueues(),
})
`

/**
 * The project's env source: production's values, as a secrets manager gives them to whoever may
 * read them. Here, a file the test writes.
 */
const ENV_CONFIG = `import { readFileSync } from "node:fs"

export default {
  vars: { DATABASE_URL: "prod" },
  source: {
    names: async () => [],
    write: async () => {},
    read: async (env) =>
      env === "prod" ? JSON.parse(readFileSync(process.env.SIXB_E2E_PROD_VALUES, "utf8")) : {},
  },
}
`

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
  await symlink(join(repoRoot, "packages/sixb"), join(modules, "sixb"))
  for (const [name, path] of [
    ["cli", "packages/cli"],
    ["core", "packages/core"],
    ["pg", "storage/pg"],
    ["ducklake", "storage/ducklake"],
    ["blob-local", "storage/blob-local"],
  ] as const) {
    await symlink(join(repoRoot, path), join(modules, "@sixb", name))
  }
  await symlink("../sixb/src/index.ts", join(modules, ".bin", "sixb"))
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
  await writeFile(join(work, ".gitignore"), ".sixb/\n")
  await symlink(await installDependencies(), join(work, "node_modules"))
  await git(work, "add", "-A")
  await git(work, "commit", "--quiet", "-m", "project")
  await git(work, "push", "--quiet", "origin", "main")
  await git(work, "checkout", "--quiet", "-b", BRANCH)
  await writeFile(join(work, "sixb.config.ts"), `${CONFIG}\n// Churn comes next.\n`)
  await git(work, "commit", "--quiet", "-am", "churn")
  await git(work, "push", "--quiet", "origin", BRANCH)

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
  }
  await writeFile(join(directory, "prod-values.json"), JSON.stringify(productionValues))

  const apiPort = await freePort()
  apiUrl = `http://127.0.0.1:${apiPort}`
  production = new SixbHost({
    id: projectId,
    ontology: [project.Order],
    actions: [project.ship],
    datasets: [project.sales, project.doubled],
    pipelines: [project.totals],
    groups: [project.staff],
    roles: project.roles,
    source: { repository: origin, previewDomain: PREVIEW_DOMAIN },
    sandboxes: new LocalSandboxFactory({ isolation: "none" }),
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
    blobStorage: new LocalBlobStorage({ basePath: productionValues.FILES_PATH }),
    queues: new InMemoryQueues(),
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

  const server = new SixbServer({
    host: production,
    hostname: "127.0.0.1",
    port: apiPort,
    quiet: true,
    browser: { publicOrigin: apiUrl, allowedOrigins: ["http://localhost:3000"] },
  })
  await server.start()
  cleanups.push(() => server.stop({ timeoutMs: 0 }))

  const worker = new BranchWorker(production, { productionEnv: async () => productionValues })
  await worker.start()
  cleanups.push(() => worker.stop())

  // Ada signed in with \`sixb login\`: her session, as the device flow leaves it.
  const { session, tokens } = production.auth.prepareBearerSession({
    userId: "usr_ada",
    clientName: "sixb CLI",
    now: new Date(),
  })
  await storage.auth.sessions.create(session)
  configHome = join(directory, "config")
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
    { env: { XDG_CONFIG_HOME: configHome } }
  )
}, SETUP_MS)

afterAll(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
}, SETUP_MS)

// ─── The developer's `sixb dev --branch` ────────────────────────────────────

interface DevProcess {
  readonly apiUrl: string
  /** Where its dev process writes down what reached it. */
  readonly seenFile: string
  readonly output: () => string
  /** Waits for a line of output matching `pattern`, at most `ms`. */
  line(pattern: RegExp, ms?: number): Promise<string>
  /** Sends `signal`, if any, then waits for the exit, at most `ms`: killed past it. */
  stop(signal: NodeJS.Signals | null, ms?: number): Promise<number>
  readonly exited: Promise<number>
  /** The branch CLI token Ada's programs reach its local API with, once read. */
  token?: string
}

/** `sixb dev --branch` in Ada's checkout, signed in to production with her profile. */
function devOnBranch(env: Record<string, string> = {}): Promise<DevProcess> {
  return sixbDev(["--branch"], env)
}

/** `sixb dev` in Ada's checkout, with `args`, signed in to production with her profile. */
async function sixbDev(args: string[], env: Record<string, string> = {}): Promise<DevProcess> {
  const port = await freePort()
  const seenFile = join(directory, `seen-${port}.json`)
  const lines: string[] = []
  const waiters = new Set<() => void>()
  const proc = Bun.spawn(["bun", cliEntry, "dev", ...args, "--port", String(port)], {
    cwd: work,
    env: {
      ...process.env,
      CI: "1",
      NO_COLOR: "1",
      XDG_CONFIG_HOME: configHome,
      SIXB_API_URL: "",
      // What must never reach a dev process: the profile it signs in with, and a token.
      SIXB_PROFILE: "shop",
      SIXB_API_TOKEN: "sixb_pat_must_not_reach_the_branch",
      SIXB_TOKEN: "sixb_pat_nor_this_one",
      SIXB_E2E_SEEN: seenFile,
      SIXB_E2E_PROD_VALUES: join(directory, "prod-values.json"),
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  // Whatever happens to the test, the process goes with it.
  const killTimer = setTimeout(() => proc.kill("SIGKILL"), ATTACHED_MS + 4 * STEP_MS)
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
    apiUrl: `http://127.0.0.1:${port + 1}`,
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

const row = () => storage.hostedBranches.get({ projectId, name: BRANCH })

/** What reached a dev process of `dev`: its branch, its values, its argv. */
async function seenBy(dev: DevProcess) {
  return JSON.parse(await readFile(dev.seenFile, "utf8")) as {
    branch: string
    nodeEnv: string | null
    databaseUrl: string | null
    argv: string[]
    signIn: (string | null)[]
  }
}

/**
 * The branch CLI token `sixb dev --branch` signed Ada in with, through the branch's handover, and
 * left for `sixb use` beside her profile: how her own programs reach the branch's local API.
 */
async function signedIn(dev: DevProcess): Promise<string> {
  if (dev.token) return dev.token

  const directory = join(configHome, "sixb", "branches-here")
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

/** `path` on the branch's local API, as Ada, signed in through the branch's handover. */
async function local<T>(dev: DevProcess, path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(new URL(path, dev.apiUrl), {
    ...init,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${await signedIn(dev)}`,
      ...init?.headers,
    },
  })
  const body = await response.json()
  if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(body)}`)
  return body as T
}

const orders = async (dev: DevProcess) =>
  (
    await local<{ objects: { primaryId: string; properties: { status?: string } }[] }>(
      dev,
      "/api/objects?objectTypeId=order&limit=50"
    )
  ).objects
    .map((object) => `${object.primaryId}:${object.properties.status ?? "-"}`)
    .sort()

// ─── The tests ───────────────────────────────────────────────────────────────

describe("sixb dev --branch", () => {
  test(
    "runs local code on production's providers opened on the branch, as Ada, on this computer only",
    async () => {
      const dev = await devOnBranch()
      cleanups.push(() => dev.stop("SIGINT"))
      await dev.line(/\[SixbDev\] Ready/, ATTACHED_MS)

      // What Ada reads in her terminal: `sixb dev --branch` created the branch, and nothing runs
      // it in a sandbox, so there is no preview to speak of.
      const { namespace, wanted } = (await row())!
      const output = dev.output()
      expect(wanted).toBe("stopped")
      expect(output).toMatch(/▰ feature\/churn · production's data from (just now|\d+ min ago)/)
      expect(output).not.toContain("[SixbDev] Preview:")

      // Its dev process runs the branch as production runs, with production's values read from the
      // env source in memory: none on its command line, none of production's sign-in.
      const seen = await seenBy(dev)
      expect(seen).toMatchObject({
        branch: BRANCH,
        nodeEnv: "production",
        databaseUrl: productionValues.DATABASE_URL,
      })
      expect(seen.signIn).toEqual(["", "", "", ""])
      expect(seen.argv.join(" ")).not.toContain("sixb_")
      expect(seen.argv.join(" ")).not.toContain("postgres://")
      expect(await readdir(work)).not.toContain(".env")

      // Nobody is let in without a session: Ada signs in through the branch's handover, as herself.
      const anonymous = await fetch(new URL("/api/objects?objectTypeId=order", dev.apiUrl))
      expect(anonymous.status).toBe(401)
      expect(await local(dev, "/api/auth/session")).toMatchObject({
        authenticated: true,
        user: { id: "usr_ada" },
      })

      // The branch's copy: production's orders, read from production's storage, on the branch.
      expect(await orders(dev)).toEqual(["ord-1:-", "ord-2:-"])

      // A write lands on the branch, never on production's data.
      await local(dev, "/api/actions/ship", {
        method: "POST",
        body: JSON.stringify({
          subject: { kind: "object", objectTypeId: "order", primaryId: "ord-1" },
        }),
      })
      expect(await orders(dev)).toEqual(["ord-1:shipped", "ord-2:-"])
      expect((await productionOrders().get("ord-1"))?.properties.status).toBeUndefined()

      // A pipeline reads the branch's copy of production's dataset, and writes the branch's own.
      const { runId } = await local<{ runId: string }>(dev, "/api/pipelines/totals/runs", {
        method: "POST",
      })
      await until(
        () => local<{ run: { status: string } }>(dev, `/api/pipeline-runs/${runId}`),
        (body) => body.run.status === "succeeded" || body.run.status === "failed"
      ).then((body) => expect(body.run.status).toBe("succeeded"))
      const rows = await local<{ rows: { id: string; total: number }[] }>(
        dev,
        `/api/datasets/sales_doubled/rows?limit=${SALES * 2}`
      )
      expect(rows.rows).toHaveLength(SALES)
      expect(rows.rows.reduce((sum, sale) => sum + sale.total, 0)).toBe(SALES * (SALES + 1))
      expect(await production.lakeStorage.getLatestVersion("sales_doubled")).toBeNull()

      // Ada starts its sandbox, paused while her computer holds the branch. She pushes: the
      // sandbox's checkout takes it, and her terminal says so, once.
      await createTestSixb(production, {
        authorization: resolveAuthorizationContext({
          principal: { type: "user", id: "usr_ada" },
          groupIds: ["staff"],
          roles: production.definitions.security.listResolvedRoles(),
        }),
      }).branches.start(BRANCH)
      await writeFile(join(work, "notes.ts"), "export const notes = []\n")
      await git(work, "add", "notes.ts")
      await git(work, "commit", "--quiet", "-m", "notes")
      await git(work, "push", "--quiet", "origin", BRANCH)
      const head = (await git(work, "rev-parse", "--short=7", "HEAD")).trim()
      expect(await dev.line(/Pushed /, 2 * STEP_MS)).toBe(
        `[SixbDev] Pushed ${head} · the preview runs it when you stop.`
      )
      const renewedAt = (await row())?.attachment?.expiresAt.getTime()
      await until(row, (current) => (current?.attachment?.expiresAt.getTime() ?? 0) > renewedAt!)
      expect(dev.output().match(/Pushed /g)).toHaveLength(1)

      // Its preview waits for Ada, and says so.
      const preview = await fetch(`${apiUrl}/`, {
        headers: { host: `${namespace}.${PREVIEW_DOMAIN}` },
      })
      expect(preview.status).toBe(503)
      expect(await preview.text()).toBe(
        "This branch is running on Ada's computer. It comes back here when they stop."
      )

      // Nobody else may reach it: a name other than this computer's is refused, Ada's token or not.
      const elsewhere = await fetch(new URL("/api/objects?objectTypeId=order", dev.apiUrl), {
        headers: { host: "dev.shop.test", authorization: `Bearer ${await signedIn(dev)}` },
      })
      expect(elsewhere.status).toBe(403)

      // Ada hands it back: production's sandbox runs her last push again.
      expect(await dev.stop("SIGINT")).toBe(0)
      expect(dev.output()).toContain(
        "[SixbDev] Handed feature/churn back: its preview runs your last push again."
      )
      expect((await row())?.attachment).toBeNull()
      await until(row, (current) => current?.state === "ready", ATTACHED_MS)
    },
    SETUP_MS + ATTACHED_MS * 2
  )

  test(
    "stops once another computer takes the branch",
    async () => {
      const dev = await devOnBranch()
      cleanups.push(() => dev.stop("SIGINT"))
      await dev.line(/\[SixbDev\] Ready/, ATTACHED_MS)

      // What the branch wrote last time is still there.
      expect(await orders(dev)).toEqual(["ord-1:shipped", "ord-2:-"])

      // Bo takes it over from his computer.
      const bo = createTestSixb(production, {
        authorization: resolveAuthorizationContext({
          principal: { type: "user", id: "usr_bo" },
          groupIds: ["staff"],
          roles: production.definitions.security.listResolvedRoles(),
        }),
      }).branches
      const taken = await bo.attach(BRANCH, { machine: "bo-mbp", takeOver: true })
      expect(taken.status).toBe("attached")

      // Within a renewal, Ada's `sixb dev` stops, and says who took it, and nothing else: not
      // what its dev process said as it stopped.
      await dev.line(/took it over/)
      expect(await dev.stop(null)).toBe(1)
      const lines = dev.output().split("\n")
      const ready = lines.findIndex((line) => line.startsWith("[SixbDev] Ready"))
      const since = lines.slice(ready + 1)
      const noise = /^\s+at |error|unhandled|closed|exited/i
      expect(since.filter((line) => noise.test(line))).toEqual([])
      expect(since.slice(-2)).toEqual([
        "[SixbDev] This machine no longer runs branch 'feature/churn': Bo took it over on bo-mbp.",
        "[SixbDev] Run `sixb dev --branch feature/churn` again, with --take-over if another computer took it.",
      ])

      if (taken.status === "attached") {
        await bo.releaseAttachment(BRANCH, {
          id: taken.attachment.id,
          secret: taken.attachment.secret,
        })
      }
    },
    ATTACHED_MS + 2 * STEP_MS
  )

  test(
    "plain sixb dev stays on local data, and says once that this git branch is next to production",
    async () => {
      // The project's own lake, which plain `sixb dev` runs on.
      await mkdir(join(work, ".sixb", "lake", "data"), { recursive: true })
      const dev = await sixbDev([])
      cleanups.push(() => dev.stop("SIGINT"))

      expect(await dev.line(/is next to production too/)).toBe(
        "[SixbDev] This git branch is next to production too: sixb dev --branch runs your code on its data."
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
})
