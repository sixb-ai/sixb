import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import {
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  SixbHost,
} from "@sixb/core"
import {
  type AutomaticWorkflowRunDispatchInput,
  WorkflowRunDispatcher,
} from "@sixb/core/internal/workflows"
import { WorkflowRunError } from "@sixb/core/storage"
import { createPgClient, type SQL } from "../src/pg-client"
import { createTestStorage, disposeTestStorage } from "./helpers"

// Runs an orchestrator admits together, for events of one schedule: one transaction for the new
// runs, and each other request alone, as `dispatch` handles it.

const PROJECT_ID = "batches"

const classify = defineWorkflowStep("classify")
  .input({ threadId: "string" })
  .output({ label: "string" })
  .run(({ input }) => ({ label: input.threadId }))

const classifyThread = defineWorkflow("classify-thread")
  .input({ threadId: "string" })
  .then(classify)

/** One run of a thread at a time, the next one the oldest requested. */
const replyToThread = defineWorkflow("reply-to-thread")
  .input({ threadId: "string" })
  .concurrency({ key: ({ input }) => input.threadId, limit: 1 })
  .then(classify)

const disposables: (() => Promise<unknown>)[] = []

afterEach(async () => {
  for (const dispose of disposables.splice(0).reverse()) await dispose()
})

async function project() {
  const { storage, schemaName, connectionString } = await createTestStorage()
  disposables.push(() => disposeTestStorage(storage))

  const host = new SixbHost({
    id: PROJECT_ID,
    ontology: [],
    workflows: [classifyThread, replyToThread],
    storage,
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
  const dependencies = {
    id: host.id,
    definitions: host.definitions,
    storage,
    events: host.events,
  }
  const dispatcher = new WorkflowRunDispatcher(dependencies)

  const sql = createPgClient({ connectionString, schemaName, max: 1 })
  disposables.push(() => sql.end())

  const count = async () => {
    const [row] = await sql<{ runs: number; executions: number }[]>`
      SELECT
        (SELECT count(*)::int FROM workflow_runs) AS runs,
        (SELECT count(*)::int FROM executions WHERE executor_kind = 'workflow') AS executions
    `
    return row
  }

  return { storage, dependencies, dispatcher, count, sql }
}

function request(
  eventId: string,
  threadId: unknown = eventId,
  workflowId: string = classifyThread.id
): AutomaticWorkflowRunDispatchInput {
  return {
    workflowId,
    runId: `workflow:${workflowId}:schedule:on-thread:event:${eventId}`,
    input: { threadId } as Record<string, unknown>,
    scheduleId: "on-thread",
    source: { type: "event", eventId },
    correlationId: eventId,
  }
}

describe("WorkflowRunDispatcher.dispatchMany on PostgreSQL", () => {
  // Reproduce: queue every prepared request in `queueTogether`, the replayed one included; the
  // insert meets its run id, and the whole batch is rejected.
  test("queues the new runs together, and answers a replay, a repeat and a bad input alone", async () => {
    const { dispatcher, count } = await project()
    const replayed = await dispatcher.dispatch(request("e0"))

    const settled = await dispatcher.dispatchMany([
      request("e1"),
      request("e0"),
      request("e2"),
      request("e1"),
      request("e3", 42),
    ])

    expect(settled.map((result) => result.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "fulfilled",
      "fulfilled",
      "rejected",
    ])
    const values = settled.map((result) => (result.status === "fulfilled" ? result.value : null))
    expect(values.map((value) => value?.created)).toEqual([true, false, true, false, undefined])
    expect(values[1]?.runId).toBe(replayed.runId)
    expect(values[3]?.runId).toBe(values[0]?.runId)
    expect(await count()).toEqual({ runs: 3, executions: 3 })

    // The orchestrator replays a batch it is not sure went out: nothing is queued twice.
    const again = await dispatcher.dispatchMany([request("e1"), request("e2")])
    expect(again.map((result) => result.status === "fulfilled" && result.value.created)).toEqual([
      false,
      false,
    ])
    expect(await count()).toEqual({ runs: 3, executions: 3 })
  })

  // Reproduce: call `storage.transaction` directly in `queueTogether`. A batch that waits for a lock
  // then stops the orchestrator's other admissions (`pg-admission.e2e.ts`).
  test("admits a batch, and a run alone, as short work", async () => {
    const { storage, dispatcher } = await project()
    const transaction = spyOn(storage, "transaction")

    await dispatcher.dispatchMany([request("e1"), request("e2")])
    await dispatcher.dispatch(request("e3"))

    expect(transaction.mock.calls.map(([, options]) => options)).toEqual([
      { short: true },
      { short: true },
    ])
  })

  // Reproduce: create the executions in a transaction of their own in `queueTogether`; the batch
  // fails, and leaves an execution behind for a run that was never queued.
  test("queues none of a batch whose run one was queued meanwhile, and rejects", async () => {
    const { storage, dependencies, dispatcher, count } = await project()
    await dispatcher.dispatch(request("e2"))

    // The read that finds what is already queued runs before the batch's transaction: here it
    // misses the run of e2, as it would one queued between them.
    const unaware = new WorkflowRunDispatcher({
      ...dependencies,
      storage: new Proxy(storage, {
        get: (target, key, receiver) =>
          key === "workflowRuns"
            ? new Proxy(target.workflowRuns, {
                get: (runs, name, runsReceiver) =>
                  name === "findRequested"
                    ? async () => new Set<string>()
                    : Reflect.get(runs, name, runsReceiver),
              })
            : Reflect.get(target, key, receiver),
      }),
    })

    const error = await unaware
      .dispatchMany([request("e1"), request("e2")])
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(WorkflowRunError)
    expect(await count()).toEqual({ runs: 1, executions: 1 })
  })

  const BACKLOG = 10_000

  // What the batches read, not how long they take. The first ones make the connections keep plans
  // of almost empty tables. Reproduce: in `queueMany`, join `executions` to the batch; in
  // `LAST_QUEUED_OF_KEYS`, read the `max(queued_at)` of each key's queued runs; or in
  // `findRequested`, use a tagged template, which keeps its plan. Each reads the whole backlog.
  test("a batch reads none of the project's backlog, even before the tables have statistics", async () => {
    const { storage, dispatcher, sql } = await project()
    const batch = (name: string) =>
      dispatcher.dispatchMany(
        Array.from({ length: 10 }, (_, index) =>
          request(`${name}-${index}`, `${name}-${index}`, replyToThread.id)
        )
      )

    await sql.unsafe(`
      ALTER TABLE executions SET (autovacuum_enabled = false);
      ALTER TABLE workflow_runs SET (autovacuum_enabled = false);
    `)
    for (let round = 0; round < 10; round += 1) await batch(`first-${round}`)
    await sql.unsafe(`
      INSERT INTO executions (project_id, id, executor_kind, executor_id, source_kind, source_id,
        requester_group_ids, correlation_id, authority_kind, authority_primitive_kind,
        authority_primitive_id, created_at)
      SELECT '${PROJECT_ID}', 'execution-' || n, 'workflow', 'run-' || n, 'event', 'event-' || n,
        '[]', 'event-' || n, 'trustedPrimitive', 'workflow', '${replyToThread.id}', now()
      FROM generate_series(1, ${BACKLOG}) AS n;
      INSERT INTO workflow_runs (project_id, id, execution_id, workflow_id, status, input,
        queued_at, started_at, attempt, concurrency_key)
      SELECT '${PROJECT_ID}', 'run-' || n, 'execution-' || n, '${replyToThread.id}', 'queued', '{}',
        now(), now(), 0, 'thread-' || n
      FROM generate_series(1, ${BACKLOG}) AS n;
    `)
    // A session holds what it read for up to a second: without the flush, the rows this one's
    // foreign keys read can be counted after the reset.
    await sql`SELECT pg_stat_force_next_flush()`
    await sql`SELECT pg_stat_reset()`

    const settled = await batch("last")
    // A session tells what it read as it ends.
    await storage.close()

    expect(settled.every((result) => result.status === "fulfilled")).toBe(true)
    expect(await rowsRead(sql)).toBeLessThan(BACKLOG)
  })

  // Two batches in one millisecond, their event ids against their order. Reproduce: in `queueTimes`,
  // return `new Date()` for every run, or skip the read of what each key has queued.
  test("runs of one key start in the order they were requested, across batches too", async () => {
    const { storage, dispatcher } = await project()
    const reply = (eventId: string) => request(eventId, "thread-1", replyToThread.id)
    const batches = [
      ["e9", "e7", "e8"],
      ["e3", "e1", "e2"],
    ]

    setSystemTime(new Date())
    try {
      for (const batch of batches) await dispatcher.dispatchMany(batch.map(reply))
    } finally {
      setSystemTime()
    }

    const started: string[] = []
    for (const _ of batches.flat()) {
      const taken = await storage.workflowRuns.claimNext({
        projectId: PROJECT_ID,
        definitionHashes: new Map([[replyToThread.id, "shape"]]),
        concurrencyLimits: new Map([[replyToThread.id, 1]]),
      })
      if (!taken) break

      started.push(taken.run.id)
      await storage.workflowRuns.finish({
        projectId: PROJECT_ID,
        id: taken.run.id,
        executionToken: taken.run.execution?.token,
        status: "succeeded",
        output: {},
      })
    }

    expect(started).toEqual(batches.flat().map((eventId) => reply(eventId).runId as string))
  })

  // Two orchestrators, each with a batch of the same key. Reproduce: drop `lockConcurrencyKeys` from
  // `queueTimes`; both read that the key has nothing queued, and their runs share a millisecond.
  test("runs of one key queued by two processes at once never share a time", async () => {
    const { storage, dispatcher, dependencies } = await project()
    const other = new WorkflowRunDispatcher(dependencies)
    const reply = (eventId: string) => request(eventId, "thread-1", replyToThread.id)

    setSystemTime(new Date())
    try {
      await Promise.all(
        Array.from({ length: 10 }, (_, index) => [
          dispatcher.dispatchMany([reply(`a${index}`), reply(`b${index}`)]),
          other.dispatchMany([reply(`c${index}`), reply(`d${index}`)]),
        ]).flat()
      )
    } finally {
      setSystemTime()
    }

    const { runs } = await storage.workflowRuns.list({ projectId: PROJECT_ID, limit: 100 })
    expect(runs).toHaveLength(40)
    expect(new Set(runs.map((run) => run.queuedAt?.getTime())).size).toBe(40)
  })
})

/** The rows this database's ended sessions read of the runs and their executions, by any index. */
async function rowsRead(sql: SQL): Promise<number> {
  for (;;) {
    const [open] = await sql<{ sessions: number }[]>`
      SELECT count(*)::int AS sessions FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
        AND backend_type = 'client backend'
    `
    if (open?.sessions === 0) break
    await Bun.sleep(10)
  }

  const [read] = await sql<{ rows: number }[]>`
    SELECT sum(seq_tup_read)::int + (
      SELECT sum(idx_tup_read)::int FROM pg_stat_user_indexes
      WHERE relname IN ('executions', 'workflow_runs')
    ) AS rows
    FROM pg_stat_user_tables
    WHERE relname IN ('executions', 'workflow_runs')
  `
  return read?.rows ?? 0
}
