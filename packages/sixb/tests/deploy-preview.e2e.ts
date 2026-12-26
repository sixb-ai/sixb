import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { LocalBlobStorage } from "@sixb/blob-local"
import { BranchWorker } from "@sixb/branch-worker"
import { type DatasetDefinition, SixbHost } from "@sixb/core"
import { createAccessTokenCredential } from "@sixb/core/internal/auth"
import {
  BRANCH_HANDOVER_PREPARE_PATH,
  BRANCH_KEY_HEADER,
  branchNamespaceName,
} from "@sixb/core/internal/branches"
import type { LakeStorage } from "@sixb/core/lake-storage"
import { createTestSixb } from "@sixb/core/testing"
import { DuckLakeStorage } from "@sixb/ducklake"
import { PostgresBroker, PostgresStorage } from "@sixb/pg"
import { SixbServer } from "@sixb/server"

// `sixb deploy --preview`, for real: production on PostgreSQL behind TLS with a DuckLake lake, its
// branch worker making the copy, and the CLI run as the project's CI runs it, with a service
// account's token, and a secrets manager that gives the server production's values. The target is
// this machine: it runs the release's steps, then each of its services as a process, as
// `deploy/ssh` does with systemd. So every production role runs on the copy: `check` migrates it,
// `web` serves it, `orchestrator` starts a pipeline on its event, and `worker-group` runs that.
//
// To see what a guard proves, remove it and run this file:
// - the branch's variables on `release.env` (`preview-release.ts`): `sixb check --migrate` runs with
//   no login, and the first test fails at its deploy.
// - the branch's login in `createPgClient` (`storage/pg/src/pg-client.ts`): the preview connects
//   as production's own user, and the first test fails.
// - `production.close` in `takeDown` (`commands/deploy-preview.ts`): the copy stays, and the last
//   test fails.

const COMPOSE_FILE = join(import.meta.dir, "fixtures/branch-postgres/docker-compose.yml")
const COMPOSE_PROJECT = `sixb-deploy-preview-${process.pid}`
const compose = ["docker", "compose", "-p", COMPOSE_PROJECT, "-f", COMPOSE_FILE]

const repoRoot = resolve(import.meta.dir, "../../..")
const cliEntry = resolve(import.meta.dir, "../src/index.ts")

const projectId = "shop"
const BRANCH = "feature/churn"
const NAMESPACE = branchNamespaceName(BRANCH)
const PREVIEW_DOMAIN = "shop-previews.test"
/** Production's sales: past the 10 rows DuckLake inlines, so the branch's own write is a file. */
const SALES = 40

const SETUP_MS = 180_000
/** The copy, the release's steps and three cold starts. */
const DEPLOY_MS = 180_000
const STEP_MS = 30_000

const cleanups: (() => unknown)[] = []

let directory = ""
let work = ""
let apiUrl = ""
let token = ""
let storage: PostgresStorage
/** Production's database, as its owner looks at it. */
let database: Bun.SQL
let lake: DuckLakeStorage
let production: SixbHost
let definitions: { readonly Order: { readonly id: string }; readonly doubled: DatasetDefinition }

const DEFINITIONS = `import {
  can, col, defineAction, defineDataset, defineGroup, defineObjectType, definePipeline,
  definePipelineStep, defineRole, defineSchedule, events, project, prop,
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
export const doubled = defineDataset("sales_doubled", {
  schema: [col("id", "string"), col("total", "float64")],
})
export const shipped = defineSchedule("order-shipped")
  .on(events.object(Order).updated())
  .where((event) => event.object.p.status.eq("shipped"))
const double = definePipelineStep("double")
  .inputs({ sales })
  .output(doubled)
  .sql(({ sales }) => \`SELECT id, total * 2 AS total FROM \${sales}\`)
export const totals = definePipeline("totals").when(shipped).then(double)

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

/** Production's own providers, from the values it is given: a branch opens them on its copy. */
const CONFIG = `import { LocalBlobStorage } from "@sixb/blob-local"
import { createSixb } from "@sixb/core"
import { DuckLakeStorage } from "@sixb/ducklake"
import { PostgresBroker, PostgresStorage } from "@sixb/pg"
import { doubled, Order, roles, sales, ship, shipped, staff, totals } from "./definitions"

const env = process.env
const storage = new PostgresStorage({ connectionString: env.DATABASE_URL, schemaName: "shop_prod" })

export default createSixb({
  id: "shop",
  ontologies: [Order],
  actions: [ship],
  datasets: [sales, doubled],
  schedules: [shipped],
  pipelines: [totals],
  groups: [staff],
  roles,
  storage,
  broker: new PostgresBroker(storage),
  lakeStorage: new DuckLakeStorage({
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
  }),
  blobStorage: new LocalBlobStorage({ basePath: env.FILES_PATH }),
})
`

/** The project's secrets manager, which gives the previews' server production's values. */
const ENV_CONFIG = `import { readFileSync } from "node:fs"

export default {
  vars: { DATABASE_URL: "required", LAKE_CATALOG_PASSWORD: "prod" },
  source: {
    serverNeedsToken: false,
    names: async () => [],
    write: async () => {},
    read: async (env) => {
      if (env !== "prod") throw new Error("A preview runs with production's values.")
      return JSON.parse(readFileSync(process.env.SIXB_E2E_PRODUCTION_VALUES, "utf8"))
    },
  },
}
`

/** This machine as a deploy target: a folder per preview, and a process per service. */
const DEPLOY_CONFIG = `import { spawn, spawnSync } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

const root = process.env.SIXB_E2E_PREVIEWS
const sixb = process.env.SIXB_E2E_CLI
const folder = ({ preview }) => join(root, preview.namespace)

function stop(context) {
  const pids = join(folder(context), "pids.json")
  if (!existsSync(pids)) return
  for (const pid of JSON.parse(readFileSync(pids, "utf8"))) {
    try { process.kill(pid, "SIGKILL") } catch {}
  }
}

const target = (location) => ({
  kind: "local",
  location,
  listenAddress: () => ({ host: "127.0.0.1", port: Number(process.env.SIXB_E2E_PORT) }),
  async check() { return [{ id: "here", label: "This machine", status: "ok", detail: location }] },
  async status() { return { release: null, running: false, processes: [] } },
  async logs() {},
  async control() {},
  async previews() { return [] },
  async destroy(context) {
    stop(context)
    rmSync(folder(context), { recursive: true, force: true })
  },
  async deploy(release, source, context) {
    const code = join(folder(context), "code")
    stop(context)
    rmSync(code, { recursive: true, force: true })
    mkdirSync(code, { recursive: true })
    for (const archive of source.archives) {
      const tar = new Uint8Array(await new Response(archive.open()).arrayBuffer())
      const unpacked = spawnSync("tar", ["-x", "-f", "-", "-C", code], { input: tar })
      if (unpacked.status !== 0) throw new Error(String(unpacked.stderr))
    }
    symlinkSync(process.env.SIXB_E2E_MODULES, join(code, "node_modules"))

    // A server's environment: its own, and what the release says. Nothing of the CI job's.
    const base = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      CI: "1",
      NO_COLOR: "1",
      SIXB_E2E_PRODUCTION_VALUES: process.env.SIXB_E2E_PRODUCTION_VALUES,
    }
    // Its web server serves the API alone, which no build comes before.
    const pull = [...release.steps.env.args, "--token-file", join(root, "env-token")]
    for (const step of [{ args: pull }, ...release.steps.beforeStart]) {
      const child = spawn("bun", [sixb, ...step.args], { cwd: code, env: { ...base, ...release.env } })
      let output = ""
      child.stdout.on("data", (chunk) => { output += chunk })
      child.stderr.on("data", (chunk) => { output += chunk })
      const status = await new Promise((resolve) => child.on("close", resolve))
      if (status !== 0) throw new Error(\`sixb \${step.args.join(" ")} exited \${status}:\\n\${output}\`)
    }

    const pids = release.services.map((service) => {
      const log = openSync(join(folder(context), \`\${service.name}.log\`), "a")
      const child = spawn("bun", [sixb, ...service.command.args], {
        cwd: code,
        env: { ...base, ...service.env },
        stdio: ["ignore", log, log],
        detached: true,
      })
      closeSync(log)
      child.unref()
      return child.pid
    })
    writeFileSync(join(folder(context), "pids.json"), JSON.stringify(pids))

    const { host, port, readinessPath } = release.services.find(({ http }) => http).http
    const deadline = Date.now() + 60_000
    for (;;) {
      const ready = await fetch(\`http://\${host}:\${port}\${readinessPath}\`).catch(() => null)
      if (ready?.ok) return
      if (Date.now() > deadline) {
        throw new Error("The web server never answered:\\n" + readFileSync(join(folder(context), "web.log"), "utf8"))
      }
      await Bun.sleep(200)
    }
  },
})

export default {
  name: "shop",
  domain: "shop.test",
  target: target("production"),
  services: { web: { apiOnly: true } },
  previews: { target: target("previews"), domain: "${PREVIEW_DOMAIN}" },
}
`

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

/** The packages the project installs, from this repository. */
async function installDependencies(): Promise<string> {
  const modules = join(directory, "deps", "node_modules")
  await mkdir(join(modules, "@sixb"), { recursive: true })
  for (const [name, path] of [
    ["sixb", "packages/sixb"],
    ["core", "packages/core"],
    ["pg", "storage/pg"],
    ["ducklake", "storage/ducklake"],
    ["blob-local", "storage/blob-local"],
  ] as const) {
    await symlink(join(repoRoot, path), join(modules, "@sixb", name))
  }
  return modules
}

async function freePort(): Promise<number> {
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  const { port } = listener
  listener.stop(true)
  return port
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "sixb-deploy-preview-"))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))

  await run([...compose, "up", "-d", "--wait"])
  cleanups.push(() => run([...compose, "down", "-v", "--remove-orphans"]))
  const port = Number((await run([...compose, "port", "postgres", "5432"])).split(":").at(-1))
  const admin = new Bun.SQL(`postgres://postgres:test@127.0.0.1:${port}/postgres`, { max: 1 })
  await admin.unsafe("CREATE DATABASE shop")
  await admin.close()

  // The CI job's checkout: the git branch that was pushed.
  work = join(directory, "work")
  const modules = await installDependencies()
  await mkdir(work)
  await git(work, "init", "--quiet", "--initial-branch=main")
  await writeFile(join(work, "package.json"), '{"name":"shop","packageManager":"bun@1.4.4"}')
  await writeFile(join(work, "definitions.ts"), DEFINITIONS)
  await writeFile(join(work, "sixb.config.ts"), CONFIG)
  await writeFile(join(work, "sixb.env.ts"), ENV_CONFIG)
  await writeFile(join(work, "sixb.deploy.ts"), DEPLOY_CONFIG)
  await writeFile(join(work, ".gitignore"), ".sixb/\n.env\nnode_modules\n")
  await git(work, "add", "-A")
  await git(work, "commit", "--quiet", "-m", "project")
  await git(work, "checkout", "--quiet", "-b", BRANCH)
  await symlink(modules, join(work, "node_modules"))

  // Production, on the same definitions.
  const project = (await import(join(work, "definitions.ts"))) as Record<string, never>
  definitions = project as unknown as typeof definitions
  const connection = `postgres://postgres:test@127.0.0.1:${port}/shop?sslmode=require`
  database = new Bun.SQL(connection, { max: 1 })
  cleanups.push(() => database.close())
  storage = new PostgresStorage({ connectionString: connection, schemaName: "shop_prod", max: 6 })
  cleanups.push(() => storage.close())
  const lakeData = join(directory, "lake", "data")
  await mkdir(lakeData, { recursive: true })
  lake = new DuckLakeStorage({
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
  })
  await writeFile(
    join(directory, "production-values.json"),
    JSON.stringify({
      DATABASE_URL: connection,
      LAKE_CATALOG_PORT: String(port),
      LAKE_CATALOG_PASSWORD: "test",
      LAKE_DATA: lakeData,
      FILES_PATH: join(directory, "files"),
    })
  )

  const apiPort = await freePort()
  apiUrl = `http://127.0.0.1:${apiPort}`
  // As `sixb deploy` starts production, once `previews` is in its config.
  production = new SixbHost({
    id: projectId,
    ontology: [project.Order],
    actions: [project.ship],
    datasets: [project.sales, project.doubled],
    schedules: [project.shipped],
    pipelines: [project.totals],
    groups: [project.staff],
    roles: project.roles,
    previewDomain: PREVIEW_DOMAIN,
    storage,
    lakeStorage: lake,
    broker: new PostgresBroker(storage),
    blobStorage: new LocalBlobStorage({ basePath: join(directory, "files") }),
    auth: { id: "test", kind: "dev" },
  })
  for (const migrator of storage.migrators) await migrator.migrate()

  await people()
  await productionOrders().upsert({ properties: { id: "ord-1" } })
  await lake.createDataset(project.sales)
  const write = await lake.beginWrite({ dataset: project.sales, mode: "snapshot" })
  await write.writeRows(
    Array.from({ length: SALES }, (_, index) => ({ id: `s-${index + 1}`, total: index + 1 }))
  )
  await write.commit()

  const server = new SixbServer({
    host: production,
    hostname: "127.0.0.1",
    port: apiPort,
    quiet: true,
    browser: { publicOrigin: apiUrl, allowedOrigins: [] },
  })
  await server.start()
  cleanups.push(() => server.stop({ timeoutMs: 0 }))
  const worker = new BranchWorker(production, { productionEnv: async () => ({}) })
  await worker.start()
  cleanups.push(() => worker.stop())
}, SETUP_MS)

afterAll(async () => {
  // Whatever a test left running, before its database goes.
  const previews = join(directory, "previews")
  for (const namespace of await readdir(previews).catch(() => [])) {
    for (const pid of await pidsOf(namespace)) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {}
    }
  }
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
}, SETUP_MS)

/** Ada, who manages the project's code, and the project's CI, a service account that does too. */
async function people(): Promise<void> {
  const now = new Date()
  await storage.auth.users.create({
    projectId,
    id: "usr_ada",
    email: "ada@shop.test",
    displayName: "Ada",
  })
  await storage.auth.groupMemberships.upsert({
    projectId,
    userId: "usr_ada",
    groupId: "staff",
    source: "manual",
  })
  await storage.auth.serviceAccounts.create({
    id: "sa_ci",
    projectId,
    name: "CI",
    status: "active",
    createdByPrincipal: { type: "user", id: "usr_ada" },
    createdAt: now,
    updatedAt: now,
  })
  await storage.auth.serviceAccountGroupMemberships.upsert({
    projectId,
    serviceAccountId: "sa_ci",
    groupId: "staff",
    source: "manual",
  })
  const credential = createAccessTokenCredential("serviceAccount")
  await storage.auth.accessTokens.create({
    id: credential.tokenId,
    projectId,
    name: "CI",
    kind: "serviceAccount",
    subject: { type: "serviceAccount", id: "sa_ci" },
    tokenHash: credential.tokenHash,
    createdAt: now,
    expiresAt: new Date(now.getTime() + 24 * 60 * 60_000),
  })
  token = credential.tokenValue
}

/** `sixb` in the CI job's checkout, with the two variables it signs in with. */
async function ci(...args: string[]): Promise<{ code: number; output: string }> {
  const proc = Bun.spawn(["bun", cliEntry, ...args], {
    cwd: work,
    env: {
      ...process.env,
      CI: "1",
      NO_COLOR: "1",
      XDG_CONFIG_HOME: join(directory, "ci-config"),
      SIXB_API_URL: apiUrl,
      SIXB_API_TOKEN: token,
      SIXB_E2E_CLI: cliEntry,
      SIXB_E2E_MODULES: join(directory, "deps", "node_modules"),
      SIXB_E2E_PORT: String(previewPort),
      SIXB_E2E_PREVIEWS: join(directory, "previews"),
      SIXB_E2E_PRODUCTION_VALUES: join(directory, "production-values.json"),
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const killTimer = setTimeout(() => proc.kill("SIGKILL"), DEPLOY_MS)
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return { code, output: `${stdout}${stderr}` }
  } finally {
    clearTimeout(killTimer)
  }
}

let previewPort = 0

async function deployed(...args: string[]): Promise<string> {
  previewPort ||= await freePort()
  const { code, output } = await ci("deploy", "--preview", BRANCH, ...args)
  if (code !== 0) throw new Error(`sixb deploy exited ${code}:\n${output}`)
  return output
}

/**
 * Ada in the preview, as production signs her in: production posts who she is to the preview's
 * origin, which resolves nowhere here, so this asks at the port a reverse proxy forwards to.
 */
async function asAda(): Promise<Record<string, string>> {
  const branch = await storage.hostedBranches.get({ projectId, name: BRANCH })
  const host = `${NAMESPACE}.${PREVIEW_DOMAIN}`
  const post = async (path: string, headers: Record<string, string>, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${previewPort}${path}`, {
      method: "POST",
      headers: { host, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`)
    return (await response.json()) as Record<string, string>
  }

  const { code } = await post(
    BRANCH_HANDOVER_PREPARE_PATH,
    { [BRANCH_KEY_HEADER]: branch?.key ?? "" },
    { id: "usr_ada", email: "ada@shop.test", displayName: "Ada", groupIds: ["staff"] }
  )
  const { token: bearer } = await post(
    "/api/branch-handover/token",
    {},
    { code, clientName: "e2e" }
  )
  return { host, authorization: `Bearer ${bearer}` }
}

async function ask<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`http://127.0.0.1:${previewPort}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(await asAda()) },
  })
  const body = await response.json()
  if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(body)}`)
  return body as T
}

const previewOrders = async () =>
  (
    await ask<{ objects: { primaryId: string; properties: { status?: string } }[] }>(
      "/api/objects?objectTypeId=order&limit=50"
    )
  ).objects.map(({ primaryId, properties }) => `${primaryId}:${properties.status ?? "-"}`)

interface Orders {
  upsert(input: { properties: Record<string, unknown> }): Promise<unknown>
  get(id: string): Promise<{ properties: { status?: string } } | null>
}
const productionOrders = () =>
  createTestSixb(production).objects(definitions.Order as never) as unknown as Orders

async function pidsOf(namespace: string): Promise<number[]> {
  const path = join(directory, "previews", namespace, "pids.json")
  return JSON.parse(await readFile(path, "utf8").catch(() => "[]")) as number[]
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

const copies = () => storage.hostedBranches.listCopies({ projectId, branch: BRANCH })

const roles = async (user: string) =>
  (await database`SELECT count(*)::int AS count FROM pg_roles WHERE rolname = ${user}`) as {
    count: number
  }[]

describe("sixb deploy --preview", () => {
  test(
    "runs every production role on the branch's copy, from a CI job",
    async () => {
      const output = await deployed()

      expect(output).toContain(`Preview of ${BRANCH} deployed`)
      // The CI log says where, and shows nothing that opens the copy.
      expect(output).toContain(`https://${NAMESPACE}.${PREVIEW_DOMAIN}`)
      const [copy] = await copies()
      const login = copy?.login
      if (!login) throw new Error("The preview's copy has no login.")
      expect(output).not.toContain(login.password)

      // The web server, on production's data as it was copied.
      expect(await previewOrders()).toEqual(["ord-1:-"])
      await ask("/api/actions/ship", {
        method: "POST",
        body: JSON.stringify({
          subject: { kind: "object", objectTypeId: "order", primaryId: "ord-1" },
        }),
      })
      expect(await previewOrders()).toEqual(["ord-1:shipped"])

      // The orchestrator starts the pipeline on that event, and the workers run it.
      const runs = await until(
        () => ask<{ runs: { status: string }[] }>("/api/pipeline-runs?pipelineId=totals"),
        ({ runs }) => runs[0]?.status === "succeeded" || runs[0]?.status === "failed"
      )
      expect(runs.runs).toMatchObject([{ status: "succeeded" }])

      // Production saw none of it.
      expect((await productionOrders().get("ord-1"))?.properties.status).toBeUndefined()
      expect(await hasRows(lake, definitions.doubled)).toBe(false)

      // Three processes, within the connections the docs count. The values they run with name
      // production's own user: every connection is the copy's login all the same.
      const held = (await database`
        SELECT usename AS user, count(*)::int AS count FROM pg_stat_activity
        WHERE application_name ~ '^sixb (web|orchestrator|workers)' GROUP BY usename
      `) as { user: string; count: number }[]
      expect(held.map(({ user }) => user)).toEqual([login.user])
      expect(held[0]?.count).toBeLessThanOrEqual(18)
    },
    DEPLOY_MS + 2 * STEP_MS
  )

  test(
    "keeps what was written to the copy at the next push, and starts it over with --refresh",
    async () => {
      const [before] = await copies()
      await git(work, "commit", "--quiet", "--allow-empty", "-m", "next push")
      await deployed()

      expect((await copies()).map(({ name }) => name)).toEqual([before?.name ?? ""])
      expect(await previewOrders()).toEqual(["ord-1:shipped"])
      const { deployment } = (await storage.hostedBranches.get({ projectId, name: BRANCH })) ?? {}
      expect(deployment?.commit).toBe(await git(work, "rev-parse", "HEAD"))

      await productionOrders().upsert({ properties: { id: "ord-2" } })
      await deployed("--refresh")
      expect((await previewOrders()).sort()).toEqual(["ord-1:-", "ord-2:-"])
    },
    2 * DEPLOY_MS
  )

  test(
    "takes the preview down with its copy and its login",
    async () => {
      const user = (await copies())[0]?.login?.user ?? ""
      expect((await roles(user))[0]?.count).toBe(1)
      const pids = await pidsOf(NAMESPACE)
      expect(pids).toHaveLength(3)

      const { code, output } = await ci("deploy", "--destroy-preview", BRANCH)
      expect({ code, output }).toMatchObject({ code: 0 })

      expect(await readdir(join(directory, "previews"))).toEqual([])
      await until(copies, (left) => left.length === 0)
      expect((await roles(user))[0]?.count).toBe(0)
    },
    DEPLOY_MS
  )
})

async function hasRows(storage: LakeStorage, dataset: DatasetDefinition): Promise<boolean> {
  return (await storage.getDataset(dataset.id).catch(() => null)) !== null
}
