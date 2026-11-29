import { describe, expect, test } from "bun:test"
import type { RunExecution, Storage, WorkflowRunClaim, WorkflowRunStorage } from "../storage"
import { WorkflowRunError } from "../storage"
import { createTestWorkflowExecution } from "./workflow-execution"

export type WorkflowRunConcurrencyContractStorage = Pick<
  Storage,
  "executions" | "workflowRuns" | "transaction"
>

export interface WorkflowRunConcurrencyContractSuiteOptions<
  TStorage extends WorkflowRunConcurrencyContractStorage,
> {
  /** Factory that returns one isolated store for each test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
}

const projectId = "workflow-concurrency-contract"
// In the future, so the leases these claims take are live whatever the clock says.
const claimedAt = new Date("2100-06-01T12:00:00.000Z")
const later = new Date("2100-06-01T12:10:00.000Z")
const requestedAt = new Date("2026-06-01T12:00:00.000Z")

interface QueueOptions {
  readonly key?: string
  readonly workflowId?: string
  /** Seconds after `requestedAt`: the order runs were requested in. */
  readonly second?: number
}

interface ConcurrencyContext {
  readonly runs: WorkflowRunStorage
  readonly storage: WorkflowRunConcurrencyContractStorage
  queue(id: string, options?: QueueOptions): Promise<void>
  claim(id: string, limits?: Readonly<Record<string, number>>): Promise<WorkflowRunClaim>
}

function held(token: string): RunExecution {
  return { token, queueLeaseExpiresAt: later }
}

/**
 * A workflow's concurrency limit, as stores keep it: a queued run with a key starts only while
 * fewer than `limit` runs of its key are in progress or were requested before it. Running and
 * waiting runs count; a key never reaches another key or another workflow.
 */
export function runWorkflowRunConcurrencyContractSuite<
  TStorage extends WorkflowRunConcurrencyContractStorage,
>(label: string, options: WorkflowRunConcurrencyContractSuiteOptions<TStorage>): void {
  const withRuns = async (body: (context: ConcurrencyContext) => Promise<void>): Promise<void> => {
    const storage = await options.createStorage()
    const runs = storage.workflowRuns
    if (!runs) throw new Error("[Test] Workflow run storage is not configured for this suite.")

    const queue = async (id: string, queued: QueueOptions = {}) => {
      const workflowId = queued.workflowId ?? "classify-thread"
      const executionId = await createTestWorkflowExecution(storage.executions, {
        projectId,
        workflowId,
        runId: id,
      })

      await runs.queue({
        id,
        projectId,
        executionId,
        workflowId,
        input: {},
        queuedAt: new Date(requestedAt.getTime() + (queued.second ?? 0) * 1_000),
        ...(queued.key === undefined ? {} : { concurrencyKey: queued.key }),
      })
    }

    const claim = (
      id: string,
      limits: Readonly<Record<string, number>> = { "classify-thread": 1 }
    ) =>
      runs.startOrReclaim({
        projectId,
        id,
        execution: held(id),
        claimedAt,
        concurrencyLimits: new Map(Object.entries(limits)),
      })

    try {
      await body({ runs, storage, queue, claim })
    } finally {
      await options.cleanup?.(storage)
    }
  }

  describe(label, () => {
    test("a run keeps the key it was requested with", async () => {
      await withRuns(async ({ runs, queue }) => {
        await queue("keyed", { key: "thread-1" })
        await expect(runs.getRequested({ projectId, id: "keyed" })).resolves.toEqual({
          run: await runs.getById({ projectId, id: "keyed" }),
          join: null,
        })
        await queue("workflow-wide", { key: "" })
        await queue("unlimited")

        await expect(runs.getById({ projectId, id: "keyed" })).resolves.toMatchObject({
          concurrencyKey: "thread-1",
        })
        await expect(runs.getById({ projectId, id: "workflow-wide" })).resolves.toMatchObject({
          concurrencyKey: "",
        })
        const unlimited = await runs.getById({ projectId, id: "unlimited" })
        expect(unlimited?.concurrencyKey).toBeUndefined()
      })
    })

    test("with limit 1, the next run of a key waits until the one ahead ends", async () => {
      await withRuns(async ({ runs, queue, claim }) => {
        await queue("first", { key: "thread-1", second: 0 })
        await queue("second", { key: "thread-1", second: 1 })

        await expect(claim("first")).resolves.toMatchObject({ outcome: "started" })

        const waiting = await claim("second")
        expect(waiting).toMatchObject({ outcome: "waiting", sibling: { id: "first" } })
        expect(waiting.run.status).toBe("queued")
        await expect(runs.countAhead({ projectId, id: "second" })).resolves.toBe(1)

        await runs.finish({
          projectId,
          id: "first",
          executionToken: "first",
          status: "succeeded",
          output: {},
        })

        await expect(
          runs.oldestQueued({ projectId, ...threadKey("thread-1") })
        ).resolves.toMatchObject({ id: "second" })
        await expect(claim("second")).resolves.toMatchObject({ outcome: "started" })
        await expect(runs.countAhead({ projectId, id: "second" })).resolves.toBe(0)
      })
    })

    test("a run parked on a review still holds its key", async () => {
      await withRuns(async ({ runs, queue, claim }) => {
        await queue("reviewed", { key: "thread-1", second: 0 })
        await queue("next", { key: "thread-1", second: 1 })
        await claim("reviewed")

        await runs.nodes.start({
          projectId,
          id: "reviewed:node:0",
          workflowRunId: "reviewed",
          workflowId: "classify-thread",
          nodeIndex: 0,
          nodeType: "intervention",
          nodeId: "approve",
          nodeKey: "approve",
          input: {},
          executionToken: "reviewed",
        })
        await runs.park({
          projectId,
          id: "reviewed",
          nodeRunId: "reviewed:node:0",
          reason: "intervention",
          executionToken: "reviewed",
        })

        await expect(claim("next")).resolves.toMatchObject({
          outcome: "waiting",
          sibling: { id: "reviewed", status: "waiting" },
        })

        // Cancelling the parked run frees the key.
        await runs.cancel({ projectId, id: "reviewed", cancelledAt: claimedAt })
        await expect(claim("next")).resolves.toMatchObject({ outcome: "started" })
      })
    })

    // Reproduce: count only the runs in progress. Two runs claimed at once then both see none, and
    // a run requested later can start before one requested earlier.
    test("several workers claiming at once start the oldest runs up to the limit", async () => {
      await withRuns(async ({ runs, queue, claim }) => {
        const ids = Array.from({ length: 8 }, (_, index) => `run-${index}`)
        for (const [index, id] of ids.entries()) {
          await queue(id, { key: "thread-1", second: index })
        }

        const claims = await Promise.all(
          [...ids].reverse().map((id) => claim(id, { "classify-thread": 3 }))
        )

        const started = claims
          .filter((result) => result.outcome === "started")
          .map((result) => result.run.id)
          .sort()
        expect(started).toEqual(["run-0", "run-1", "run-2"])

        const { runs: running } = await runs.list({ projectId, statuses: ["running"] })
        expect(running).toHaveLength(3)

        await expect(runs.countAhead({ projectId, id: "run-7" })).resolves.toBe(7)
        await expect(
          runs.oldestQueued({ projectId, ...threadKey("thread-1") })
        ).resolves.toMatchObject({ id: "run-3" })
      })
    })

    test("a key never holds back another key, another workflow, or a run with no key", async () => {
      await withRuns(async ({ queue, claim }) => {
        await queue("thread-1", { key: "thread-1" })
        await queue("thread-2", { key: "thread-2" })
        await queue("other-workflow", { key: "thread-1", workflowId: "send-reminder" })
        await queue("unkeyed")

        const limits = { "classify-thread": 1, "send-reminder": 1 }
        await expect(claim("thread-1", limits)).resolves.toMatchObject({ outcome: "started" })
        await expect(claim("thread-2", limits)).resolves.toMatchObject({ outcome: "started" })
        await expect(claim("other-workflow", limits)).resolves.toMatchObject({
          outcome: "started",
        })
        await expect(claim("unkeyed", limits)).resolves.toMatchObject({ outcome: "started" })
      })
    })

    test("a workflow that no longer declares a limit lets its keyed runs start", async () => {
      await withRuns(async ({ queue, claim }) => {
        await queue("first", { key: "thread-1", second: 0 })
        await queue("second", { key: "thread-1", second: 1 })
        await claim("first")

        await expect(claim("second", {})).resolves.toMatchObject({ outcome: "started" })
      })
    })

    // Reproduce: list keyed queued runs as any queued run (`listLostPgRuns` and its kin). The held
    // runs, older, then fill `limit`, and the idle key's run, the one actually lost, is left out.
    test("the runs pass sees a key's next run once its key has room, never the runs held behind", async () => {
      await withRuns(async ({ runs, queue, claim }) => {
        await queue("busy-running", { key: "busy", second: 0 })
        for (let index = 1; index <= 5; index += 1) {
          await queue(`busy-held-${index}`, { key: "busy", second: index })
        }
        await queue("idle-next", { key: "idle", second: 10 })
        await queue("unkeyed", { second: 11 })
        await claim("busy-running")

        const lost = await listLost(runs, { limit: 2 })
        expect(lost.map((run) => run.id)).toEqual(["idle-next", "unkeyed"])
        expect(lost[0]?.roomSince).toEqual(new Date(requestedAt.getTime() + 10_000))
      })
    })

    // Reproduce: compare the runs in progress with 1 instead of the workflow's limit in the stores'
    // `listLost`. Under limit 2, the next run whose job was lost then waits for the key to be idle.
    test("under a limit above 1, a key's next run is looked at while its key has room", async () => {
      await withRuns(async ({ runs, queue, claim }) => {
        await queue("running", { key: "thread-1", second: 0 })
        await queue("next", { key: "thread-1", second: 1 })
        await claim("running", { "classify-thread": 2 })

        const limits = new Map([["classify-thread", 2]])
        await expect(listLost(runs)).resolves.toEqual([])
        const lost = await listLost(runs, { concurrencyLimits: limits })
        expect(lost.map((run) => run.id)).toEqual(["next"])

        await expect(
          listLost(runs, { concurrencyLimits: new Map([["classify-thread", 1]]) })
        ).resolves.toEqual([])
      })
    })

    test("a key's next run has had room since the last run of its key ended", async () => {
      await withRuns(async ({ runs, queue, claim }) => {
        await queue("reviewed", { key: "thread-1", second: 0 })
        await queue("next", { key: "thread-1", second: 1 })
        await claim("reviewed")

        // Held for as long as the run ahead is in progress, whatever the run's age.
        await expect(listLost(runs)).resolves.toEqual([])

        const endedAt = new Date(requestedAt.getTime() + 8 * 24 * 60 * 60_000)
        await runs.finish({
          projectId,
          id: "reviewed",
          executionToken: "reviewed",
          status: "succeeded",
          output: {},
          finishedAt: endedAt,
        })

        const [next] = await listLost(runs, { queuedBefore: later })
        expect(next).toMatchObject({ id: "next", roomSince: endedAt })
        await expect(listLost(runs, { queuedBefore: endedAt })).resolves.toHaveLength(1)
        await expect(
          listLost(runs, { queuedBefore: new Date(endedAt.getTime() - 1) })
        ).resolves.toEqual([])

        // The job the pass brings starts it: its key has room.
        await expect(claim("next")).resolves.toMatchObject({ outcome: "started" })
      })
    })

    test("a join is kept under the run id its request asked for, once", async () => {
      await withRuns(async ({ runs }) => {
        const join = {
          projectId,
          runId: "thread-changed:event-2",
          workflowId: "classify-thread",
          joinedRunId: "thread-changed:event-1",
          input: { thread: { objectTypeId: "EmailThread", primaryId: "thread-1" } },
          requestedBy: { type: "user", id: "user_ada" } as const,
          source: { type: "event", eventId: "event-2" } as const,
          correlationId: "event-2",
          joinedAt: requestedAt,
        }

        await expect(runs.joins.record(join)).resolves.toEqual(join)
        await expect(runs.joins.get({ projectId, runId: join.runId })).resolves.toEqual(join)
        await expect(runs.getRequested({ projectId, id: join.runId })).resolves.toEqual({
          run: null,
          join,
        })
        await expect(runs.getRequested({ projectId, id: "nothing" })).resolves.toEqual({
          run: null,
          join: null,
        })

        const again = await runs.joins
          .record({ ...join, joinedRunId: "another" })
          .catch((error) => error)
        expect(again).toBeInstanceOf(WorkflowRunError)
        await expect(runs.joins.get({ projectId, runId: join.runId })).resolves.toMatchObject({
          joinedRunId: "thread-changed:event-1",
        })

        await expect(
          runs.joins.get({ projectId: "another-project", runId: join.runId })
        ).resolves.toBeNull()
      })
    })

    // Reproduce on PostgreSQL: drop the key's lock from `oldestQueued`. Both requests then find
    // nothing to join and queue a run each.
    test("requests that join in one transaction each queue one run for a key", async () => {
      await withRuns(async ({ storage }) => {
        const request = (id: string) =>
          storage.transaction(async (tx) => {
            const runs = tx.workflowRuns
            if (!runs) throw new Error("[Test] Workflow run storage is not configured.")

            const waiting = await runs.oldestQueued({ projectId, ...threadKey("thread-1") })
            if (waiting) return waiting.id

            const executionId = await createTestWorkflowExecution(tx.executions, {
              projectId,
              workflowId: "classify-thread",
              runId: id,
            })
            await runs.queue({
              id,
              projectId,
              executionId,
              workflowId: "classify-thread",
              input: {},
              concurrencyKey: "thread-1",
            })
            return id
          })

        const joined = await Promise.all(
          Array.from({ length: 10 }, (_, index) => request(`request-${index}`))
        )

        expect(new Set(joined).size).toBe(1)

        const runs = storage.workflowRuns
        const { runs: queued } = (await runs?.list({ projectId, statuses: ["queued"] })) ?? {
          runs: [],
        }
        expect(queued.map((run) => run.id)).toEqual([...new Set(joined)])
      })
    })
  })
}

function listLost(
  runs: WorkflowRunStorage,
  options: {
    readonly queuedBefore?: Date
    readonly limit?: number
    readonly concurrencyLimits?: ReadonlyMap<string, number>
  } = {}
) {
  return runs.listLost({
    projectId,
    queuedBefore: options.queuedBefore ?? claimedAt,
    lapsedBy: requestedAt,
    orphanedBefore: requestedAt,
    limit: options.limit ?? 10,
    ...(options.concurrencyLimits ? { concurrencyLimits: options.concurrencyLimits } : {}),
  })
}

function threadKey(concurrencyKey: string) {
  return { workflowId: "classify-thread", concurrencyKey }
}
