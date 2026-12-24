import { afterAll, beforeAll, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { $, SQL } from "bun"

// A process stays within its database connection budget, whatever it does at once: the pool, the
// listener for queued work, lease renewals and the lake's catalog together.
//
// Its connections log in as a role of their own, which `pg_stat_activity` counts apart from this
// test's. Its own PostgreSQL, on a port Docker picks, so it runs beside the packages' suites.

const PROCESS = join(import.meta.dir, "fixtures/connection-budget/process.ts")
const WORKER_GROUP_CONNECTIONS = 12
const BRANCH_CONNECTIONS = 6

const CONTAINER_BUDGET_MS = 90_000
const PROCESS_BUDGET_MS = 60_000
/** Production's storage lets its connection go a second after its last query, on a branch. */
const PRODUCTION_LETS_GO_MS = 10_000

const container = `sixb-connection-budget-${randomUUID()}`
let admin: SQL
let port = 0

beforeAll(async () => {
  await $`docker run -d --rm --name ${container} --tmpfs /var/lib/postgresql/data -e POSTGRES_PASSWORD=test -p 127.0.0.1::5432 pgvector/pgvector:0.8.1-pg17`.quiet()
  const published = await $`docker port ${container} 5432`.text()
  port = Number(published.trim().split("\n")[0]?.split(":").at(-1))

  admin = new SQL(`postgres://postgres:test@127.0.0.1:${port}/postgres`)
  await untilPostgresAnswers()
  // Production's login creates a role for each branch.
  await admin.unsafe("CREATE ROLE budget_process LOGIN CREATEROLE PASSWORD 'budget'")
}, CONTAINER_BUDGET_MS)

afterAll(async () => {
  await admin?.close()
  await $`docker rm -f ${container}`.quiet().nothrow()
})

// The process runs as a worker group, as `sixb serve worker-group` starts it, so its budget is the
// role's: 12.
//
// Reproduce: size the pool `max ?? 10` in `PostgresStorage` again, or drop the budget from
// `resolveMaxConcurrentOperations` in DuckLake, and the process opens more than 12. Drop
// `readApplicationName` from either provider, and its connections go by the driver's name.
test("a worker group's connections never pass its budget, and carry its name", async () => {
  const database = await newDatabase("budget")
  const dataDir = await mkdtemp(join(tmpdir(), "sixb-connection-budget-"))

  try {
    const { peak, names } = await measure(
      spawn({ SIXB_ROLE: "worker-group", BUDGET_DATABASE_URL: database, BUDGET_DATA_DIR: dataDir })
    )

    expect(peak).toBeLessThanOrEqual(WORKER_GROUP_CONNECTIONS)
    // The load reached the budget: a process that opened fewer would pass the check above anyway.
    expect(peak).toBeGreaterThanOrEqual(WORKER_GROUP_CONNECTIONS - 1)
    expect([...names].sort()).toEqual(["sixb workers", "sixb workers lake"])
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
}, 120_000)

// A branch's runtime connects to production's database, where its copy is a schema, and holds
// production's storage and lake beside the branch's: they only open it.
//
// Reproduce: drop the branch's default from `readConnectionBudget` (core), and the process opens
// more than 6. Drop `opensTheBranchOnly` from `PostgresStorage`, and production's connection stays.
// Drop `releaseConnections` from `DuckLakeBranches.open`, and production's lake keeps one beside
// the branch's 6.
test("a branch's process, production's providers included, never passes a branch's budget", async () => {
  const database = await newDatabase("budget_branch")
  const dataDir = await mkdtemp(join(tmpdir(), "sixb-connection-budget-branch-"))
  const env = { BUDGET_DATABASE_URL: database, BUDGET_DATA_DIR: dataDir }

  try {
    const created = spawn({ ...env, BUDGET_STEP: "branch" })
    expect(await created.proc.exited, await created.stderr).toBe(0)

    const branch = spawn({
      ...env,
      SIXB_BRANCH: "feature/budget",
      SIXB_BRANCH_COPY: "feature/budget@1a2b3c4d",
    })
    await untilPrinted(branch, "opened")

    // What production's storage opened the branch with, it lets go before the load starts.
    const deadline = Date.now() + PRODUCTION_LETS_GO_MS
    while ((await openConnections()).includes("sixb")) {
      if (Date.now() > deadline) throw new Error("[Test] Production's storage kept its connection.")
      await Bun.sleep(50)
    }
    branch.proc.stdin.write("go\n")
    await branch.proc.stdin.flush()

    const { peak, names } = await measure(branch)

    expect(peak).toBeLessThanOrEqual(BRANCH_CONNECTIONS)
    expect(peak).toBeGreaterThanOrEqual(BRANCH_CONNECTIONS - 1)
    // The branch's storage connects as the branch's role, its lake under the process's name.
    expect(names.has("sixb")).toBe(false)
    expect(names.has("sixb lake")).toBe(true)
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
}, 120_000)

interface Spawned {
  readonly proc: Bun.Subprocess<"pipe", "pipe", "pipe">
  readonly stdout: ReadableStreamDefaultReader<Uint8Array>
  readonly stderr: Promise<string>
  printed: string
}

function spawn(env: Record<string, string>): Spawned {
  const proc = Bun.spawn(["bun", PROCESS], {
    cwd: import.meta.dir,
    env: { ...process.env, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  })
  const killTimer = setTimeout(() => proc.kill(), PROCESS_BUDGET_MS)
  void proc.exited.then(() => clearTimeout(killTimer))

  return {
    proc,
    stdout: proc.stdout.getReader(),
    stderr: new Response(proc.stderr).text(),
    printed: "",
  }
}

/** The most connections the process had open at once from its `ready` on, and their names. */
async function measure(spawned: Spawned): Promise<{ peak: number; names: Set<string> }> {
  await untilPrinted(spawned, "ready")

  let peak = 0
  const names = new Set<string>()
  let exited = false
  void spawned.proc.exited.then(() => (exited = true))
  while (!exited) {
    const open = await openConnections()
    peak = Math.max(peak, open.length)
    for (const name of open) names.add(name)
    await Bun.sleep(5)
  }

  expect(await spawned.proc.exited, await spawned.stderr).toBe(0)
  return { peak, names }
}

async function newDatabase(name: string): Promise<string> {
  await admin.unsafe(`CREATE DATABASE ${name} OWNER budget_process`)
  return `postgres://budget_process:budget@127.0.0.1:${port}/${name}`
}

/** The name of each connection the process has open. */
async function openConnections(): Promise<string[]> {
  const rows = await admin<{ application_name: string }[]>`
    SELECT application_name FROM pg_stat_activity WHERE usename = 'budget_process'
  `
  return rows.map((row) => row.application_name)
}

async function untilPrinted(spawned: Spawned, line: string): Promise<void> {
  const decoder = new TextDecoder()
  while (!spawned.printed.includes(line)) {
    const { done, value } = await spawned.stdout.read()
    if (done) {
      throw new Error(
        `[Test] The process ended before it printed '${line}': ${spawned.printed}${await spawned.stderr}`
      )
    }
    spawned.printed += decoder.decode(value)
  }
}

async function untilPostgresAnswers(): Promise<void> {
  const deadline = Date.now() + CONTAINER_BUDGET_MS / 2
  for (;;) {
    try {
      await admin`SELECT 1`
      return
    } catch (error) {
      if (Date.now() > deadline) throw error
      await Bun.sleep(200)
    }
  }
}
