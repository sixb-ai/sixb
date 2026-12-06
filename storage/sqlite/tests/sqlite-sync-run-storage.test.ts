import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test"
import {
  type QueueSyncRunInput,
  type SixbFailure,
  SyncRunError,
  type SyncRunFailureCode,
  type SyncRunStorage,
} from "@sixb/core/storage"
import { createTestSyncExecution, startTestSyncRun } from "@sixb/core/testing"
import { SqliteStorage } from "../src"

const FAILURE: SixbFailure<SyncRunFailureCode> = {
  code: "internal.unexpected",
  message: "Database connection lost",
  retryable: false,
  at: "2026-04-06T15:00:00.420Z",
  details: { provider: "erp" },
}

describe("SqliteSyncRunStorage", () => {
  let database: SqliteStorage
  let storage: SyncRunStorage

  beforeEach(() => {
    database = new SqliteStorage()
    storage = database.syncRuns
  })

  afterEach(() => {
    database.close()
  })

  /**
   * Starts a run as a worker's claim does. With `startedAt`, the clock is pinned there for the queue
   * and the claim, so the run's times are exact.
   */
  async function startSyncRun(
    input: Omit<QueueSyncRunInput, "executionId"> & { readonly startedAt?: Date }
  ) {
    const { startedAt, ...run } = input
    if (startedAt) setSystemTime(startedAt)
    try {
      return await startTestSyncRun(database, run)
    } finally {
      if (startedAt) setSystemTime()
    }
  }

  test("starts and finishes runs with checkpoints", async () => {
    await startSyncRun({
      id: "run-1",
      projectId: "my-app",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "snapshot",
      startedAt: new Date("2026-04-06T15:00:00.000Z"),
    })

    const finished = await storage.finish({
      id: "run-1",
      projectId: "my-app",
      status: "succeeded",
      finishedAt: new Date("2026-04-06T15:00:01.280Z"),
      rowsRead: 1250,
      output: {
        datasetId: "raw.erp.orders",
        versionId: "ver_123",
      },
      checkpoint: {
        cursor: "cursor-2",
        seenIds: ["evt-1", "evt-2"],
      },
    })

    expect(finished.status).toBe("succeeded")
    expect(finished.output).toEqual({
      datasetId: "raw.erp.orders",
      versionId: "ver_123",
    })
    expect(finished.checkpoint).toEqual({
      cursor: "cursor-2",
      seenIds: ["evt-1", "evt-2"],
    })

    await startSyncRun({
      id: "run-null",
      projectId: "my-app",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "append",
    })
    const nullFinished = await storage.finish({
      id: "run-null",
      projectId: "my-app",
      status: "succeeded",
      rowsRead: 0,
      output: {
        datasetId: "raw.erp.orders",
        versionId: "ver_null",
      },
      checkpoint: null,
    })
    const storedNull = await storage.getById({ projectId: "my-app", id: "run-null" })
    expect(nullFinished.checkpoint).toBeNull()
    expect(storedNull?.checkpoint).toBeNull()

    await startSyncRun({
      id: "run-empty",
      projectId: "my-app",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "append",
    })
    const emptyFinished = await storage.finish({
      id: "run-empty",
      projectId: "my-app",
      status: "succeeded",
      rowsRead: 0,
      checkpoint: { cursor: "cursor-empty" },
    })
    expect(emptyFinished.output).toBeUndefined()
    expect(emptyFinished.checkpoint).toEqual({ cursor: "cursor-empty" })

    await startSyncRun({
      id: "run-empty-snapshot",
      projectId: "my-app",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "snapshot",
    })
    const emptySnapshotFinished = await storage.finish({
      id: "run-empty-snapshot",
      projectId: "my-app",
      status: "succeeded",
      rowsRead: 0,
    })
    expect(emptySnapshotFinished.output).toBeUndefined()

    const mergeStarted = await startSyncRun({
      id: "run-merge-noop",
      projectId: "my-app",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "merge",
    })
    const mergeFinished = await storage.finish({
      id: mergeStarted.id,
      projectId: mergeStarted.projectId,
      status: "succeeded",
      rowsRead: 1,
      checkpoint: { cursor: "cursor-merge" },
    })
    expect(mergeFinished).toMatchObject({
      mode: "merge",
      rowsRead: 1,
      checkpoint: { cursor: "cursor-merge" },
    })
    expect(mergeFinished.output).toBeUndefined()
  })

  test("stores failures and supports filtered paging", async () => {
    await startSyncRun({
      id: "run-1",
      projectId: "my-app",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "snapshot",
      startedAt: new Date("2026-04-06T15:00:00.000Z"),
    })
    await storage.finish({
      id: "run-1",
      projectId: "my-app",
      status: "failed",
      rowsRead: 23,
      error: FAILURE,
    })

    await startSyncRun({
      id: "run-2",
      projectId: "my-app",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "snapshot",
      startedAt: new Date("2026-04-06T16:00:00.000Z"),
    })

    await startSyncRun({
      id: "run-3",
      projectId: "my-app",
      syncId: "sync-customers",
      datasetId: "raw.crm.customers",
      mode: "append",
      startedAt: new Date("2026-04-06T17:00:00.000Z"),
    })

    const page = await storage.list({
      projectId: "my-app",
      statuses: ["running"],
      startedAfter: new Date("2026-04-06T15:30:00.000Z"),
      limit: 1,
      offset: 0,
    })

    expect(page.total).toBe(2)
    expect(page.hasMore).toBe(true)
    expect(page.runs.map((run) => run.id)).toEqual(["run-3"])

    const selectedSyncs = await storage.list({
      projectId: "my-app",
      syncIds: ["sync-customers"],
    })
    expect(selectedSyncs.total).toBe(1)
    expect(selectedSyncs.runs.map((run) => run.id)).toEqual(["run-3"])

    // An empty allowlist must deny all — never fall through to an unfiltered list.
    const noneAllowed = await storage.list({ projectId: "my-app", syncIds: [] })
    expect(noneAllowed).toEqual({ runs: [], hasMore: false, total: 0 })

    const failed = await storage.getById({
      projectId: "my-app",
      id: "run-1",
    })
    expect(failed?.error).toEqual(FAILURE)
    expect(failed?.rowsRead).toBe(23)
  })

  test("lists the latest run for multiple sync ids", async () => {
    await startSyncRun({
      id: "run-orders-a",
      projectId: "my-app",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "snapshot",
      startedAt: new Date("2026-04-06T16:00:00.000Z"),
    })
    await storage.finish({ id: "run-orders-a", projectId: "my-app", status: "cancelled" })
    await startSyncRun({
      id: "run-orders-z",
      projectId: "my-app",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "snapshot",
      startedAt: new Date("2026-04-06T16:00:00.000Z"),
    })
    await startSyncRun({
      id: "run-customers",
      projectId: "my-app",
      syncId: "sync-customers",
      datasetId: "raw.crm.customers",
      mode: "append",
      startedAt: new Date("2026-04-06T15:00:00.000Z"),
    })
    await startSyncRun({
      id: "run-other-project",
      projectId: "other-app",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "snapshot",
      startedAt: new Date("2026-04-06T17:00:00.000Z"),
    })

    const latest = await storage.listLatestBySyncIds({
      projectId: "my-app",
      syncIds: ["sync-customers", "sync-missing", "sync-orders", "sync-orders"],
    })

    expect(latest.runs.map((run) => run.id)).toEqual(["run-customers", "run-orders-z"])
  })

  test("rejects duplicates, missing runs, and mismatched success outputs", async () => {
    await startSyncRun({
      id: "run-1",
      projectId: "my-app",
      syncId: "sync-orders",
      datasetId: "raw.erp.orders",
      mode: "snapshot",
    })

    await expect(
      storage.finish({
        id: "missing",
        projectId: "my-app",
        status: "failed",
        error: { ...FAILURE, message: "boom" },
      })
    ).rejects.toBeInstanceOf(SyncRunError)

    await expect(
      storage.finish({
        id: "run-1",
        projectId: "my-app",
        status: "succeeded",
        rowsRead: 10,
        output: {
          datasetId: "raw.erp.invoices",
          versionId: "ver_1",
        },
      })
    ).rejects.toBeInstanceOf(SyncRunError)
  })

  test("rejects a run whose execution authorizes a different Sync", async () => {
    const executionId = await createTestSyncExecution(database.executions, {
      projectId: "my-app",
      syncId: "sync-customers",
      runId: "run-1",
    })

    await expect(
      storage.queue({
        id: "run-1",
        projectId: "my-app",
        executionId,
        syncId: "sync-orders",
        datasetId: "raw.erp.orders",
        mode: "snapshot",
      })
    ).rejects.toBeInstanceOf(SyncRunError)
  })
})
