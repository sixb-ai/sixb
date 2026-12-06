import { describe, expect, test } from "bun:test"
import type { RecordRunJoinInput, RequestedRun, RunJoinRecord, Storage } from "../storage"
import { PipelineRunError, SyncRunError } from "../storage"
import { queueTestPipelineRun } from "./pipeline-execution"
import { startTestRun } from "./run-claim"
import { queueTestSyncRun } from "./sync-execution"

export type RunJoinStorageContractStorage = Pick<
  Storage,
  "executions" | "syncRuns" | "pipelineRuns" | "transaction"
>

export interface RunJoinStorageContractSuiteOptions<
  TStorage extends RunJoinStorageContractStorage,
> {
  /** Factory that returns one isolated store for each test. */
  readonly createStorage: () => TStorage | Promise<TStorage>
  readonly cleanup?: (storage: TStorage) => void | Promise<void>
}

const projectId = "run-join-contract"
/** Far ahead: no claim starts a run queued more than a week ago. */
const requestedAt = new Date("2100-01-01T09:00:00.000Z")

/** The part of a sync or pipeline run store a request that joins a run reads and writes. */
interface JoinablePrimitive {
  readonly RunError: new (message: string) => Error
  /**
   * Queue a run, `second` seconds after `requestedAt`. `key` is another key requests may join
   * under: a connection of the sync, or another pipeline.
   */
  queue(id: string, options?: { second?: number; key?: string }): Promise<unknown>
  start(id: string): Promise<unknown>
  /** Among the runs queued more than `second` seconds after `requestedAt`, or all of them. */
  oldestId(options?: { key?: string; second?: number }): Promise<string | undefined>
  runs(storage: RunJoinStorageContractStorage): JoinStore
}

/** What a join reads and writes, the same for both stores. */
interface JoinStore {
  readonly joins: {
    record(input: RecordRunJoinInput): Promise<RunJoinRecord>
    get(params: {
      readonly projectId: string
      readonly runId: string
    }): Promise<RunJoinRecord | null>
  }
  getRequested(params: RunIdParams): Promise<RequestedRun<{ readonly id: string }>>
  getById(params: RunIdParams): Promise<{ readonly id: string } | null>
  lockRunId(params: RunIdParams): Promise<void>
}

interface RunIdParams {
  readonly projectId: string
  readonly id: string
}

function syncPrimitive(storage: RunJoinStorageContractStorage): JoinablePrimitive {
  const runs = (target: RunJoinStorageContractStorage) => {
    if (!target.syncRuns) throw new Error("Sync run storage is not configured for this test.")
    return target.syncRuns
  }

  return {
    RunError: SyncRunError,
    queue: (id, options = {}) =>
      queueTestSyncRun(storage, {
        projectId,
        id,
        syncId: "import-threads",
        ...(options.key === undefined ? {} : { connectionId: options.key }),
        datasetId: "raw.threads",
        mode: "append",
        queuedAt: new Date(requestedAt.getTime() + (options.second ?? 0) * 1000),
      }),
    start: (id) => startTestRun(runs(storage), { projectId, id }),
    oldestId: async ({ key, second = -1 } = {}) =>
      (
        await runs(storage).oldestQueued({
          projectId,
          syncId: "import-threads",
          ...(key === undefined ? {} : { connectionId: key }),
          queuedAfter: new Date(requestedAt.getTime() + second * 1000),
        })
      )?.id,
    runs,
  }
}

function pipelinePrimitive(storage: RunJoinStorageContractStorage): JoinablePrimitive {
  const runs = (target: RunJoinStorageContractStorage) => {
    if (!target.pipelineRuns) {
      throw new Error("Pipeline run storage is not configured for this test.")
    }
    return target.pipelineRuns
  }

  return {
    RunError: PipelineRunError,
    queue: (id, options = {}) =>
      queueTestPipelineRun(storage, {
        projectId,
        id,
        pipelineId: options.key ?? "prepare-threads",
        queuedAt: new Date(requestedAt.getTime() + (options.second ?? 0) * 1000),
      }),
    start: (id) => startTestRun(runs(storage), { projectId, id }),
    oldestId: async ({ key = "prepare-threads", second = -1 } = {}) =>
      (
        await runs(storage).oldestQueued({
          projectId,
          pipelineId: key,
          queuedAfter: new Date(requestedAt.getTime() + second * 1000),
        })
      )?.id,
    runs,
  }
}

/**
 * What a request that joins a sync or pipeline run that has not started relies on: the oldest
 * such run of its key, and a join kept under its own run id, which answers with the joined run
 * from then on. Each provider runs it; pg proves its locks in its own e2e.
 */
export function runRunJoinStorageContractSuite<TStorage extends RunJoinStorageContractStorage>(
  name: string,
  options: RunJoinStorageContractSuiteOptions<TStorage>
): void {
  async function withPrimitive(
    kind: "sync" | "pipeline",
    run: (primitive: JoinablePrimitive, storage: TStorage) => Promise<void>
  ): Promise<void> {
    const storage = await options.createStorage()
    try {
      await run(kind === "sync" ? syncPrimitive(storage) : pipelinePrimitive(storage), storage)
    } finally {
      await options.cleanup?.(storage)
    }
  }

  describe.each(["sync", "pipeline"] as const)(`${name} %s run joins`, (kind) => {
    test("the oldest run of its key that has not started is the one to join", async () => {
      await withPrimitive(kind, async (primitive) => {
        await expect(primitive.oldestId()).resolves.toBeUndefined()

        await primitive.queue("started", { second: 0 })
        await primitive.queue("later", { second: 2 })
        await primitive.queue("oldest-waiting", { second: 1 })
        await primitive.queue("elsewhere", { second: 1, key: "grace" })
        await primitive.start("started")

        await expect(primitive.oldestId()).resolves.toBe("oldest-waiting")
        await expect(primitive.oldestId({ second: 1 })).resolves.toBe("later")
        await expect(primitive.oldestId({ second: 2 })).resolves.toBeUndefined()
        await expect(primitive.oldestId({ key: "grace" })).resolves.toBe("elsewhere")
        await expect(primitive.oldestId({ key: "nobody" })).resolves.toBeUndefined()
      })
    })

    test("a join is kept under the run id its request asked for, once", async () => {
      await withPrimitive(kind, async (primitive, storage) => {
        const runs = primitive.runs(storage)
        await primitive.queue("event-1")

        const join = {
          projectId,
          runId: "event-2",
          joinedRunId: "event-1",
          requestedBy: { type: "user", id: "user_ada" },
          source: { type: "event", eventId: "event-2" },
          correlationId: "event-2",
          joinedAt: requestedAt,
        } as const satisfies RecordRunJoinInput

        await expect(runs.joins.record(join)).resolves.toEqual(join)
        await expect(runs.joins.get({ projectId, runId: "event-2" })).resolves.toEqual(join)
        await expect(runs.getRequested({ projectId, id: "event-2" })).resolves.toEqual({
          run: null,
          join,
        })
        await expect(runs.getRequested({ projectId, id: "event-1" })).resolves.toEqual({
          run: await runs.getById({ projectId, id: "event-1" }),
          join: null,
        })
        await expect(runs.getRequested({ projectId, id: "nothing" })).resolves.toEqual({
          run: null,
          join: null,
        })

        const again = await runs.joins
          .record({ ...join, joinedRunId: "another" })
          .catch((error: unknown) => error)
        expect(again).toBeInstanceOf(primitive.RunError)
        await expect(runs.getRequested({ projectId, id: "event-2" })).resolves.toMatchObject({
          join: { joinedRunId: "event-1" },
        })

        await expect(
          runs.getRequested({ projectId: "another-project", id: "event-2" })
        ).resolves.toEqual({ run: null, join: null })
      })
    })

    test("a join recorded in a transaction that fails is not kept", async () => {
      await withPrimitive(kind, async (primitive, storage) => {
        await primitive.queue("event-1")

        const failed = await storage
          .transaction(
            async (tx) => {
              const runs = primitive.runs(tx)
              await runs.lockRunId({ projectId, id: "event-2" })
              await runs.joins.record({
                projectId,
                runId: "event-2",
                joinedRunId: "event-1",
                source: { type: "event", eventId: "event-2" },
                correlationId: "event-2",
              })

              throw new Error("admission failed")
            },
            { isolation: "readCommitted" }
          )
          .catch((error: Error) => error.message)

        expect(failed).toBe("admission failed")
        await expect(
          primitive.runs(storage).getRequested({ projectId, id: "event-2" })
        ).resolves.toEqual({ run: null, join: null })
      })
    })
  })
}
