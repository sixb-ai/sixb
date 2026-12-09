import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { join } from "node:path"
import { InMemoryQueues, migrateStorage, type SixbHost } from "@sixb/core"
import { republishLostRuns } from "@sixb/core/internal/workers"
import { enqueueWorkflowResume } from "@sixb/core/internal/workflows"
import type { WorkflowRunRecord } from "@sixb/core/storage"
import { isStorageSerializationFailure } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { SQL } from "bun"
import type { PostgresStorage } from "../../../storage/pg/src"
import { WorkflowWorker } from "../../workflow-worker/src"
import { createSixbApi, SixbServer } from "../src/server"
import {
  classifyThread,
  classifyThreadJoined,
  createProjectHost,
  followUpThread,
  holdThread,
  onHeld,
  thread,
} from "./fixtures/workflow-concurrency/project"
import { createTestBrowserPolicy } from "./helpers"

// One run at a time per key, on PostgreSQL with real workers: an email thread classified on every
// change, with and without join; a bulk load of 13,000 requests over 1,000 threads; a worker killed
// while it holds a thread; a run parked on a sleep that still holds its thread.
//
// Every "never two at once" below is read from the runs' recorded start and end times, never from
// when the test saw something. To see what each guard proves, remove it and run this file:
// - the lock in `oldestQueued` (pg-workflow-run-storage.ts): "five changes with join" queues more
//   than one run behind the first.
// - `wakeNextWorkflowRun` in `WorkflowWorkerObserver`: each run behind another starts only at its
//   next look, a minute later, and every scenario times out.
// Two runs of one key claimed at once are the shared contract's case
// (`workflow-run-concurrency-contract.ts`): here, runs of one thread arrive a thousand requests
// apart, as in a real import, and never race.

const KILLED_PROCESS = join(import.meta.dir, "fixtures/workflow-concurrency/hold-and-hang.ts")
const PROCESS_BUDGET_MS = 30_000
const SIGKILL_EXIT_CODE = 137
const projectId = "inbox"

let connectionString: string
const cleanups: (() => Promise<void>)[] = []

beforeAll(() => {
  if (!process.env.DATABASE_URL) {
    throw new Error("Run server E2E tests with bun run test:e2e to provision the test database")
  }
  connectionString = process.env.DATABASE_URL
})

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** One schema per test, migrated, dropped afterwards. */
async function createSchema(): Promise<string> {
  const schemaName = `workflow_concurrency_${randomUUID().replaceAll("-", "_")}`
  const { storage } = createProjectHost({ connectionString, schemaName })
  await migrateStorage(storage)
  await storage.close()

  cleanups.push(async () => {
    const sql = new SQL({ url: connectionString, max: 1 })
    try {
      await sql.unsafe(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)
    } finally {
      await sql.close()
    }
  })
  return schemaName
}

/** A process of the deployment: its host, its worker, and its API when it serves one. */
async function startProcess(options: {
  readonly schemaName: string
  readonly queues: InMemoryQueues
  readonly concurrency?: number
  readonly api?: boolean
}) {
  const { host, storage } = createProjectHost({
    connectionString,
    schemaName: options.schemaName,
    queues: options.queues,
    poolSize: 6,
  })
  cleanups.push(() => storage.close())

  const worker = new WorkflowWorker(host, { concurrency: options.concurrency ?? 2 })
  await worker.start()
  cleanups.push(() => worker.stop())

  let baseUrl = ""
  if (options.api) {
    const app = createSixbApi(
      new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
    )
    const server = Bun.serve({ port: 0, fetch: (request) => app.fetch(request) })
    cleanups.push(() => server.stop(true))
    baseUrl = server.url.toString()
  }

  return { host, storage, worker, baseUrl }
}

/** A change of the thread, as its event schedule would request a run for it. */
async function requestRun(
  host: SixbHost,
  workflowId: string,
  threadId: string,
  runId?: string
): Promise<{ readonly runId: string; readonly created: boolean }> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await createTestSixb(host).workflows.requestById({
        workflowId,
        input: thread(threadId),
        ...(runId === undefined ? {} : { runId }),
      })
    } catch (error) {
      // A request still runs at SERIALIZABLE, and retries as the projects do (a fix of its own).
      if (!isStorageSerializationFailure(error) || attempt === 50) throw error
      await Bun.sleep(Math.random() * 20 * attempt)
    }
  }
}

async function readRun(storage: PostgresStorage, runId: string): Promise<WorkflowRunRecord | null> {
  return storage.workflowRuns.getById({ projectId, id: runId })
}

/** Waits for the run to reach a state the workers write; bounded, never a fixed sleep. */
async function waitForRun(
  storage: PostgresStorage,
  runId: string,
  reached: (run: WorkflowRunRecord | null) => boolean,
  timeoutMs = 15_000
): Promise<WorkflowRunRecord | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const run = await readRun(storage, runId)
    if (reached(run)) return run
    if (Date.now() > deadline) {
      throw new Error(`[Test] Run '${runId}' is still ${run?.status ?? "missing"}.`)
    }
    await Bun.sleep(20)
  }
}

async function withSql<T>(schemaName: string, run: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL({ url: connectionString, max: 1 })
  try {
    await sql.unsafe(`SET search_path TO "${schemaName}"`)
    return await run(sql)
  } finally {
    await sql.close()
  }
}

interface KeyRecord {
  readonly runs: number
  readonly unfinished: number
  /** Runs that started before the one ahead of them, by start time, had finished. */
  readonly overlaps: number
  /** Runs that started before a run of their key requested earlier. */
  readonly outOfOrder: number
}

/** What the database says about the runs of each key: none overlap, none overtake. */
async function keyRecord(schemaName: string, workflowId: string): Promise<KeyRecord> {
  return withSql(schemaName, async (sql) => {
    const [row] = await sql.unsafe<
      { runs: string; unfinished: string; overlaps: string; out_of_order: string }[]
    >(
      `
      WITH ordered AS (
        SELECT status,
          started_at,
          lag(finished_at) OVER (PARTITION BY concurrency_key ORDER BY started_at, id) AS previous_end,
          lag(queued_at) OVER (PARTITION BY concurrency_key ORDER BY started_at, id) AS previous_queued,
          queued_at
        FROM workflow_runs
        WHERE workflow_id = $1
      )
      SELECT count(*) AS runs,
        count(*) FILTER (WHERE status <> 'succeeded') AS unfinished,
        count(*) FILTER (WHERE previous_end IS NOT NULL AND started_at < previous_end) AS overlaps,
        count(*) FILTER (WHERE previous_queued IS NOT NULL AND queued_at < previous_queued)
          AS out_of_order
      FROM ordered
      `,
      [workflowId]
    )
    return {
      runs: Number(row?.runs),
      unfinished: Number(row?.unfinished),
      overlaps: Number(row?.overlaps),
      outOfOrder: Number(row?.out_of_order),
    }
  })
}

async function waitForAll(schemaName: string, workflowId: string, runs: number, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const record = await keyRecord(schemaName, workflowId)
    if (record.runs === runs && record.unfinished === 0) return record
    if (Date.now() > deadline) {
      throw new Error(`[Test] ${record.unfinished} of ${record.runs} runs still unfinished.`)
    }
    await Bun.sleep(100)
  }
}

describe("an email thread classified on every change", () => {
  test("five changes, one at a time: five runs, one after another", async () => {
    const schemaName = await createSchema()
    const queues = new InMemoryQueues()
    const { host, storage } = await startProcess({ schemaName, queues, concurrency: 4 })

    const started = Promise.withResolvers<void>()
    onHeld.started = () => started.resolve()
    const held = holdThread("thread-acme")

    await requestRun(host, classifyThread.id, "thread-acme", "change-1")
    await started.promise
    for (let change = 2; change <= 5; change += 1) {
      await requestRun(host, classifyThread.id, "thread-acme", `change-${change}`)
    }

    await waitForRun(storage, "change-5", (run) => run?.status === "queued")
    expect(await storage.workflowRuns.countAhead({ projectId, id: "change-5" })).toBe(4)

    held.resolve()
    const record = await waitForAll(schemaName, classifyThread.id, 5, 15_000)
    expect(record).toEqual({ runs: 5, unfinished: 0, overlaps: 0, outOfOrder: 0 })
  })

  test("five changes with join: the first run, and one more the other four share", async () => {
    const schemaName = await createSchema()
    const queues = new InMemoryQueues()
    const { host } = await startProcess({ schemaName, queues, concurrency: 4 })

    const started = Promise.withResolvers<void>()
    onHeld.started = () => started.resolve()
    const held = holdThread("thread-acme")

    const first = await requestRun(host, classifyThreadJoined.id, "thread-acme")
    await started.promise

    // Four changes at once, from four requesters: one queues the run, three join it.
    const later = await Promise.all(
      Array.from({ length: 4 }, () => requestRun(host, classifyThreadJoined.id, "thread-acme"))
    )
    const queued = new Set(later.map((result) => result.runId))
    expect(queued.size).toBe(1)
    expect(queued.has(first.runId)).toBe(false)
    expect(later.filter((result) => result.created)).toHaveLength(1)

    held.resolve()
    const record = await waitForAll(schemaName, classifyThreadJoined.id, 2, 15_000)
    expect(record).toEqual({ runs: 2, unfinished: 0, overlaps: 0, outOfOrder: 0 })
  })
})

/** A database of its own whose default isolation is REPEATABLE READ, migrated, dropped after. */
async function repeatableReadProject() {
  const database = `workflow_concurrency_rr_${randomUUID().replaceAll("-", "_")}`
  const admin = new SQL({ url: connectionString, max: 1 })
  await admin.unsafe(`CREATE DATABASE "${database}"`)
  await admin.unsafe(
    `ALTER DATABASE "${database}" SET default_transaction_isolation TO 'repeatable read'`
  )
  cleanups.push(async () => {
    await admin.unsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)
    await admin.close()
  })

  const url = new URL(connectionString)
  url.pathname = `/${database}`
  const project = createProjectHost({
    connectionString: url.toString(),
    schemaName: "inbox",
    poolSize: 10,
  })
  cleanups.push(() => project.storage.close())
  await migrateStorage(project.storage)

  return { ...project, url: url.toString() }
}

describe("on a database that defaults to REPEATABLE READ", () => {
  // Reproduce: run the join's admission at the database's default (`workflowAdmissionTransaction`
  // in run-dispatch.ts). Each request's snapshot then predates the one before it, and ten queue
  // ten.
  test("ten changes at once join one run", async () => {
    const { host, storage } = await repeatableReadProject()

    const results = await Promise.all(
      Array.from({ length: 10 }, () => requestRun(host, classifyThreadJoined.id, "thread-acme"))
    )

    expect(new Set(results.map((result) => result.runId)).size).toBe(1)
    const { runs } = await storage.workflowRuns.list({ projectId })
    expect(runs).toHaveLength(1)
  })

  // Reproduce: drop `{ isolation: "readCommitted" }` from `PgWorkflowRunStorage.startOrReclaim`.
  // The first claim's snapshot, taken at its row lock, misses the run requested before it that
  // committed while it waited for the key, and both start.
  test("two claims of one key, one waiting for the other's commit, start one run", async () => {
    const { host, storage, url } = await repeatableReadProject()
    await requestRun(host, classifyThread.id, "thread-acme", "later")

    // Hold the key, as a claim in progress does, so both claims below wait for it.
    const holder = await new SQL({ url, max: 1 }).reserve()
    cleanups.push(async () => holder.release())
    await holder.unsafe("BEGIN")
    await holder.unsafe("SELECT pg_advisory_xact_lock($1, $2)", [
      ...advisoryLockParts(
        `workflow-runs:${JSON.stringify([projectId, classifyThread.id, "thread-acme"])}`
      ),
    ])

    const claim = (id: string) =>
      storage.workflowRuns.startOrReclaim({
        projectId,
        id,
        execution: { token: id, queueLeaseExpiresAt: new Date(Date.now() + 60_000) },
        concurrencyLimits: new Map([[classifyThread.id, 1]]),
      })

    const later = claim("later")
    await waitForAdvisoryWaiters(url, 1)

    // Requested before it, committed after its snapshot: a slow requester, or a clock behind.
    await requestRun(host, classifyThread.id, "thread-acme", "earlier")
    await withSchemaSql(url, (sql) =>
      sql.unsafe(
        "UPDATE workflow_runs SET queued_at = queued_at - interval '1 minute' WHERE id = 'earlier'"
      )
    )
    const earlier = claim("earlier")
    await waitForAdvisoryWaiters(url, 2)

    await holder.unsafe("COMMIT")
    const outcomes = await Promise.all([later, earlier])

    expect(outcomes.map((claimed) => claimed.outcome).sort()).toEqual(["started", "waiting"])
    expect(outcomes.find((claimed) => claimed.outcome === "started")?.run.id).toBe("earlier")
  })
})

describe("requests for one run id at once", () => {
  // Reproduce: drop `lockRunId` from the admission in run-dispatch.ts. A duplicate then reads
  // before the first commits, finds the first's run queued for its key, and records a join to it
  // under the run's own id.
  test("a duplicate of a request that queued its run gets that run, and joins nothing", async () => {
    const schemaName = await createSchema()
    const { host, storage } = createProjectHost({ connectionString, schemaName, poolSize: 10 })
    cleanups.push(() => storage.close())

    for (let trial = 0; trial < 10; trial += 1) {
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          requestRun(host, classifyThreadJoined.id, `thread-${trial}`, `request-${trial}`)
        )
      )
      expect(new Set(results.map((result) => result.runId))).toEqual(new Set([`request-${trial}`]))
    }

    const joins = await withSchemaSql(connectionString, (sql) =>
      sql.unsafe(`SELECT run_id FROM "${schemaName}".workflow_run_joins`)
    )
    expect([...joins]).toEqual([])
  })

  // Reproduce: drop `lockRunId` as above. The request for the first key joins its queued run while
  // the one for the second, under another key's lock, queues a run of that same id.
  test("one run id asked for with two keys at once: one is admitted, the other refused", async () => {
    const schemaName = await createSchema()
    const { host, storage } = createProjectHost({ connectionString, schemaName, poolSize: 10 })
    cleanups.push(() => storage.close())

    for (let trial = 0; trial < 10; trial += 1) {
      await requestRun(host, classifyThreadJoined.id, `a-${trial}`, `waiting-${trial}`)

      const results = await Promise.allSettled([
        requestRun(host, classifyThreadJoined.id, `a-${trial}`, `twice-${trial}`),
        requestRun(host, classifyThreadJoined.id, `b-${trial}`, `twice-${trial}`),
      ])
      expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"])
    }
  })
})

/** The two keys PostgreSQL's advisory lock takes for `key`, as the stores compute them. */
function advisoryLockParts(key: string): [number, number] {
  const hash = createHash("sha256").update(key).digest()
  return [hash.readInt32BE(0), hash.readInt32BE(4)]
}

/** Waits until `count` sessions wait for an advisory lock: bounded, never a fixed sleep. */
async function waitForAdvisoryWaiters(url: string, count: number): Promise<void> {
  const deadline = Date.now() + 15_000
  const probe = new SQL({ url, max: 1 })
  try {
    for (;;) {
      const [row] = await probe.unsafe(
        "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'advisory'"
      )
      if (Number(row?.waiting) >= count) return
      if (Date.now() > deadline) throw new Error("[Test] The claims never waited for the key.")
      await Bun.sleep(10)
    }
  } finally {
    await probe.close()
  }
}

async function withSchemaSql<T>(url: string, run: (sql: SQL) => Promise<T>): Promise<T> {
  const sql = new SQL({ url, max: 1 })
  try {
    await sql.unsafe('SET search_path TO "inbox"')
    return await run(sql)
  } finally {
    await sql.close()
  }
}

describe("a bulk load", () => {
  test(
    "13,000 requests over 1,000 threads all run, never two of a thread at once",
    async () => {
      const schemaName = await createSchema()
      const queues = new InMemoryQueues()
      const processes = await Promise.all(
        Array.from({ length: 4 }, () => startProcess({ schemaName, queues, concurrency: 4 }))
      )

      const requests = Array.from({ length: 13_000 }, (_, index) => ({
        runId: `import-${index}`,
        threadId: `thread-${index % 1_000}`,
      }))
      let next = 0
      await Promise.all(
        Array.from({ length: 8 }, async (_, requester) => {
          const { host } = processes[requester % processes.length] ?? processes[0]!
          while (next < requests.length) {
            const request = requests[next++]
            if (request) await requestRun(host, classifyThread.id, request.threadId, request.runId)
          }
        })
      )

      const record = await waitForAll(schemaName, classifyThread.id, 13_000, 240_000)
      expect(record).toEqual({ runs: 13_000, unfinished: 0, overlaps: 0, outOfOrder: 0 })
    },
    { timeout: 400_000 }
  )
})

describe("a thread's run", () => {
  test("whose worker was killed while holding the thread lets the next run go once it is recovered", async () => {
    const schemaName = await createSchema()
    const runId = "classify-killed"

    const killed = Bun.spawn(
      ["bun", KILLED_PROCESS, connectionString, schemaName, runId, "thread-acme"],
      { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" }
    )
    const killTimer = setTimeout(() => killed.kill(), PROCESS_BUDGET_MS)
    try {
      for await (const chunk of killed.stdout.pipeThrough(new TextDecoderStream())) {
        if (chunk.includes("holding")) break
      }
      killed.kill("SIGKILL")
      expect(await killed.exited).toBe(SIGKILL_EXIT_CODE)
    } finally {
      clearTimeout(killTimer)
    }

    // The process is gone with its queue. The next change waits behind the run it left running.
    const queues = new InMemoryQueues()
    const { host, storage } = await startProcess({ schemaName, queues })
    await requestRun(host, classifyThread.id, "thread-acme", "classify-next")

    expect(await readRun(storage, runId)).toMatchObject({ status: "running" })
    expect(await readRun(storage, "classify-next")).toMatchObject({ status: "queued" })

    // Its lease lapses; the runs pass brings it back, and its end starts the next one.
    await withSql(schemaName, (sql) =>
      sql.unsafe(
        "UPDATE workflow_runs SET execution_queue_lease_expires_at = now() - interval '1 hour' WHERE id = $1",
        [runId]
      )
    )
    expect(await runRunsPass(host)).toMatchObject({ republished: 1 })

    await waitForRun(storage, "classify-next", (run) => run?.status === "succeeded")
    expect(await keyRecord(schemaName, classifyThread.id)).toEqual({
      runs: 2,
      unfinished: 0,
      overlaps: 0,
      outOfOrder: 0,
    })
  })

  test("parked on a sleep still holds its thread, and its end or cancel lets the next go", async () => {
    const schemaName = await createSchema()
    const queues = new InMemoryQueues()
    const retried = watchRetries(queues)
    const { host, storage, baseUrl } = await startProcess({ schemaName, queues, api: true })

    await requestRun(host, followUpThread.id, "thread-acme", "follow-up-1")
    await waitForRun(storage, "follow-up-1", (run) => run?.status === "waiting")
    await requestRun(host, followUpThread.id, "thread-acme", "follow-up-2")
    await requestRun(host, followUpThread.id, "thread-acme", "follow-up-3")

    // A worker looked at both and left them queued; the run page says why.
    await waitForLooks(retried, ["follow-up-2", "follow-up-3"])
    expect(await runDetail(baseUrl, "follow-up-2")).toMatchObject({
      status: "queued",
      waitingBehind: 1,
    })
    expect(await runDetail(baseUrl, "follow-up-3")).toMatchObject({ waitingBehind: 2 })

    // The sleep is over: the run ends, and the next one starts and parks on its own sleep.
    const woken = await storage.workflowRuns.wake({
      projectId,
      id: "follow-up-1",
      nodeRunId: "follow-up-1:node:1",
    })
    if (!woken) throw new Error("[Test] Run 'follow-up-1' was not sleeping.")
    await enqueueWorkflowResume(queues.workflows, { projectId, run: woken.run })

    await waitForRun(storage, "follow-up-1", (run) => run?.status === "succeeded")
    await waitForRun(storage, "follow-up-2", (run) => run?.status === "waiting")
    expect(await readRun(storage, "follow-up-3")).toMatchObject({ status: "queued" })

    // Cancelling the parked run frees the thread for the last one.
    const cancelled = await fetch(new URL("api/workflow-runs/follow-up-2/cancel", baseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })
    expect(cancelled.status).toBe(200)
    await waitForRun(storage, "follow-up-3", (run) => run?.status === "waiting")
  })
})

async function runDetail(baseUrl: string, runId: string): Promise<Record<string, unknown>> {
  const response = await fetch(new URL(`api/workflow-runs/${runId}`, baseUrl))
  const body = (await response.json()) as { readonly run: Record<string, unknown> }
  return body.run
}

/** The jobs a worker has sent back for later, by id: a held run's look ends there. */
function watchRetries(queues: InMemoryQueues): Set<string> {
  const retried = new Set<string>()
  const retry = queues.workflows.retry.bind(queues.workflows)
  queues.workflows.retry = async (input) => {
    retried.add(input.jobId)
    return retry(input)
  }
  return retried
}

async function waitForLooks(retried: ReadonlySet<string>, jobIds: readonly string[]) {
  const deadline = Date.now() + 15_000
  while (!jobIds.every((id) => retried.has(id))) {
    if (Date.now() > deadline) throw new Error("[Test] The held runs were never looked at.")
    await Bun.sleep(20)
  }
}

function runRunsPass(host: SixbHost) {
  return republishLostRuns({
    projectId: host.id,
    storage: host.storage,
    queues: host.queues,
    events: host.events,
    now: new Date(),
  })
}
