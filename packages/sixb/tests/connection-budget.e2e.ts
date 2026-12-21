import { afterAll, beforeAll, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { $, SQL } from "bun"

// A process stays within its database connection budget, whatever it does at once: the pool, the
// listener for queued work, lease renewals and the lake's catalog together. The process runs as a
// worker group, as `sixb serve worker-group` starts it, so its budget is the role's: 12.
//
// Its connections log in as a role of their own, which `pg_stat_activity` counts apart from this
// test's. Its own PostgreSQL, on a port Docker picks, so it runs beside the packages' suites.
//
// Reproduce: size the pool `max ?? 10` in `PostgresStorage` again, or drop the budget from
// `resolveMaxConcurrentOperations` in DuckLake, and the process opens more than 12. Drop
// `readApplicationName` from either provider, and its connections go by the driver's name.

const PROCESS = join(import.meta.dir, "fixtures/connection-budget/process.ts")
const WORKER_GROUP_CONNECTIONS = 12

const CONTAINER_BUDGET_MS = 90_000
const PROCESS_BUDGET_MS = 60_000

const container = `sixb-connection-budget-${randomUUID()}`
let admin: SQL
let port = 0

beforeAll(async () => {
  await $`docker run -d --rm --name ${container} -e POSTGRES_PASSWORD=test -p 127.0.0.1::5432 pgvector/pgvector:0.8.1-pg17`.quiet()
  const published = await $`docker port ${container} 5432`.text()
  port = Number(published.trim().split("\n")[0]?.split(":").at(-1))

  admin = new SQL(`postgres://postgres:test@127.0.0.1:${port}/postgres`)
  await untilPostgresAnswers()
}, CONTAINER_BUDGET_MS)

afterAll(async () => {
  await admin?.close()
  await $`docker rm -f ${container}`.quiet().nothrow()
})

test("a worker group's connections never pass its budget, and carry its name", async () => {
  await admin.unsafe("CREATE ROLE budget_process LOGIN PASSWORD 'budget'")
  await admin.unsafe("CREATE DATABASE budget OWNER budget_process")
  const dataDir = await mkdtemp(join(tmpdir(), "sixb-connection-budget-"))

  try {
    const proc = Bun.spawn(["bun", PROCESS], {
      cwd: import.meta.dir,
      env: {
        ...process.env,
        SIXB_ROLE: "worker-group",
        BUDGET_DATABASE_URL: `postgres://budget_process:budget@127.0.0.1:${port}/budget`,
        BUDGET_DATA_DIR: dataDir,
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const killTimer = setTimeout(() => proc.kill(), PROCESS_BUDGET_MS)
    const stderr = new Response(proc.stderr).text()

    let peak = 0
    const names = new Set<string>()
    let exited = false
    void proc.exited.then(() => (exited = true))
    await untilReady(proc.stdout, stderr)
    while (!exited) {
      const open = await openConnections()
      peak = Math.max(peak, open.length)
      for (const name of open) names.add(name)
      await Bun.sleep(5)
    }
    clearTimeout(killTimer)

    expect(await proc.exited, await stderr).toBe(0)
    expect(peak).toBeLessThanOrEqual(WORKER_GROUP_CONNECTIONS)
    // The load reached the budget: a process that opened fewer would pass the check above anyway.
    expect(peak).toBeGreaterThanOrEqual(WORKER_GROUP_CONNECTIONS - 1)
    expect([...names].sort()).toEqual(["sixb workers", "sixb workers lake"])
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
}, 120_000)

/** The name of each connection the process has open. */
async function openConnections(): Promise<string[]> {
  const rows = await admin<{ application_name: string }[]>`
    SELECT application_name FROM pg_stat_activity WHERE usename = 'budget_process'
  `
  return rows.map((row) => row.application_name)
}

async function untilReady(
  stdout: ReadableStream<Uint8Array>,
  stderr: Promise<string>
): Promise<void> {
  const decoder = new TextDecoder()
  let printed = ""
  for await (const chunk of stdout) {
    printed += decoder.decode(chunk)
    if (printed.includes("ready")) return
  }
  throw new Error(`[Test] The process ended before its load started: ${printed}${await stderr}`)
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
