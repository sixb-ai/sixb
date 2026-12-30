import { afterEach, beforeEach, expect, test } from "bun:test"
import type { ProjectionRunClaim, ProjectionRunStorage } from "@sixb/core/storage"
import { startTestProjectionRun } from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createPgClient, type SQL } from "../src/pg-client"
import { getPostgresStorageTestingAdapter } from "../src/testing"
import { createTestStorage, disposeTestStorage, TEST_POOL_SIZE, waitForLockWait } from "./helpers"

// A projection commit fences its run row FOR KEY SHARE, and migration 147 makes the row's
// execution token a key (README.md, "Run fences"). Removal proofs:
// - fence `FOR UPDATE` (or `FOR NO KEY UPDATE`) in `requireRunning`: the renewal waits for the
//   fenced commit, and the first test fails;
// - drop `idx_projection_runs_execution_key`: a token update is then a no-key update, which a
//   key-share lock lets through, and the second test fails.
//
// Renewals have a connection of their own, outside the pool (README.md, `max`). Removal proof: renew
// on `this.sql` in `PgProjectionRunStorage.renew`, and the third test fails at its bound. They share
// it, each waiting at most a second for its row's lock: drop the `lock_timeout` of `renewPgLease`,
// and the fourth test fails at its bound.

const PROJECT = "run-fences"

let storage: PostgresStorage
let sql: SQL
let connectionString: string

beforeEach(async () => {
  const created = await createTestStorage()
  storage = created.storage
  connectionString = created.connectionString
  sql = createPgClient({ connectionString, schemaName: created.schemaName, max: 2 })
})

afterEach(async () => {
  await sql.end()
  await disposeTestStorage(storage)
})

test("the run's lease renewal goes on while a fenced commit holds the run", async () => {
  const claim = await startRun()
  const fence = await holdFence(claim)

  let renewed: boolean | undefined
  const renewal = storage.projectionRuns
    .renew({ projectId: PROJECT, id: claim.run.id, executionToken: token(claim) })
    .then((result) => (renewed = result))
  // Returns once the renewal is done, or once it waits on a lock.
  await waitForLockWait(connectionString, renewal)
  const renewedBesideTheCommit = renewed
  fence.release()
  await fence.committed

  expect(renewedBesideTheCommit).toBe(true)
})

// Removal proof: lock `"update"` in `PgProjectionRunStorage.update`; the progress then waits for the
// chunk, and every later chunk of the run behind it, one at a time.
test("a run records its progress while one of its chunks commits", async () => {
  const claim = await startRun()
  const fence = await holdFence(claim)

  let sourceRowsRead: number | undefined
  const update = storage.projectionRuns
    .update({
      projectId: PROJECT,
      id: claim.run.id,
      identity: claim.run.identity,
      executionToken: token(claim),
      progress: { sourceRowsRead: 1_000 },
    })
    .then((run) => (sourceRowsRead = run.progress.sourceRowsRead))
  await waitForLockWait(connectionString, update)
  const recordedBesideTheCommit = sourceRowsRead
  fence.release()
  await fence.committed

  expect(recordedBesideTheCommit).toBe(1_000)
})

test("a takeover waits for a fenced commit, and a claim passes the run by", async () => {
  const claim = await startRun()
  const fence = await holdFence(claim)

  // The lease lapses, as a worker that stopped renewing lets it: an update of no key column.
  await sql`
    UPDATE projection_runs SET execution_lease_expires_at = now() - interval '1 second'
    WHERE project_id = ${PROJECT} AND id = ${claim.run.id}
  `
  expect(await storage.projectionRuns.claimNext({ projectId: PROJECT })).toBeNull()

  let taken = false
  const takeover = sql`
    UPDATE projection_runs SET execution_token = 'another-execution'
    WHERE project_id = ${PROJECT} AND id = ${claim.run.id}
  `.then(() => (taken = true))
  await waitForLockWait(connectionString, takeover)
  expect(taken).toBe(false)

  fence.release()
  await fence.committed
  await takeover
  expect(taken).toBe(true)
})

// A worker gives a run up while the batch it sent is still landing. Removal proof: lock `"fence"`
// whatever `updatesRun` says in `PgProjectionRunStorage.lockForMaterialization`; both then share the
// row and wait for each other to update it, a deadlock. The end of an object or link projection's
// run is proven by the materializer contract, "ends a run as succeeded when its commit lands
// meanwhile".
test("the end of a telemetry run waits for its batch still landing, and sees it", async () => {
  const claim = await startTelemetryRun()
  const execution = {
    id: claim.run.id,
    projectId: PROJECT,
    executionToken: token(claim),
    identity: claim.run.identity,
  }

  const batch = await holdFence(claim, {
    updatesRun: true,
    write: (runs) =>
      runs.advanceTelemetryCheckpoint({
        ...execution,
        batchOrdinal: 0,
        batchRowCount: 2,
        batchRowsSkipped: 0,
        inputExhausted: false,
      }),
  })

  const ending = storage.transaction(async ({ projectionRuns }) => {
    const run = await projectionRuns!.lockForMaterialization(execution, { updatesRun: true })
    await projectionRuns!.finish({ ...execution, protocol: "telemetry", status: "cancelled" })
    return run.telemetryCheckpoint?.nextBatchOrdinal
  })
  await waitForLockWait(connectionString, ending)
  batch.release()

  await batch.committed
  expect(await ending).toBe(1)
})

test("a renewal does not wait for a connection while work holds the whole pool", async () => {
  const claim = await startRun()
  const release = await holdPool()

  const renewal = storage.projectionRuns.renew({
    projectId: PROJECT,
    id: claim.run.id,
    executionToken: token(claim),
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve("still waiting after 3 s"), 3_000)
  })
  const outcome = await Promise.race([renewal, bound])
  clearTimeout(timer)
  release()

  expect(outcome).toBe(true)
})

test("a renewal that waits on its run's row gives up, and the renewals after it go on", async () => {
  const locked = await startRun("locked-run")
  const free = await startRun("free-run")
  const lock = await holdRow(locked)

  const waiting = storage.projectionRuns
    .renew({ projectId: PROJECT, id: locked.run.id, executionToken: token(locked) })
    .catch((error: unknown) => error)
  await waitForLockWait(connectionString, waiting)
  const next = storage.projectionRuns.renew({
    projectId: PROJECT,
    id: free.run.id,
    executionToken: token(free),
  })

  const outcomes = await within(3_000, Promise.all([waiting, next]))
  lock.release()
  await lock.committed

  expect(outcomes).not.toBe("still waiting")
  const [gaveUp, renewed] = outcomes as [unknown, boolean]
  expect(gaveUp).toMatchObject({ code: "storage.unavailable", cause: { code: "55P03" } })
  expect(renewed).toBe(true)
})

// A run has several chunks in flight, so one of them always holds its fence. Removal proof: drop the
// `lease_over` check of `PgProjectionRunStorage.lockForMaterialization`; the next chunk then takes
// the fence beside the one before it, and the cancel is still waiting once that one is done.
test("a cancel waits for the commits a run has open, and for none after them", async () => {
  const claim = await startRun()
  const { id } = claim.run
  const open = await holdFence(claim)

  expect(await storage.projectionRuns.interrupt({ projectId: PROJECT, id })).toBe(true)
  const cancel = storage.projectionRuns.cancel({
    projectId: PROJECT,
    id,
    cancelledAt: new Date(),
    error: {
      code: "runtime.cancelled",
      message: "Cancelled.",
      retryable: false,
      at: new Date().toISOString(),
    },
  })
  await waitForLockWait(connectionString, cancel)
  const next = await holdFence(claim).catch((error: unknown) => error)
  open.release()
  await open.committed
  const outcome = await within(3_000, cancel)
  if (!(next instanceof Error)) (next as { release(): void }).release()

  expect(next).toBeInstanceOf(Error)
  expect(outcome).toMatchObject({ outcome: "cancelled", run: { status: "cancelled" } })
})

async function startRun(id = "fenced-run"): Promise<ProjectionRunClaim> {
  return startTestProjectionRun(storage, {
    projectId: PROJECT,
    id,
    identity: {
      // One run of a projection at a time: each run here is of a projection of its own.
      projectionId: `devices-${id}`,
      projectionKind: "object",
      protocol: "replacement",
      datasetVersion: {
        datasetId: "devices",
        versionId: "version-1",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      ontologyRevision: "ontology-1",
      projectionRevision: "projection-1",
      ownershipHash: "ownership-1",
    },
    target: { objectTypeId: "Device" },
  })
}

async function startTelemetryRun(): Promise<ProjectionRunClaim> {
  return startTestProjectionRun(storage, {
    projectId: PROJECT,
    id: "fenced-telemetry-run",
    identity: {
      projectionId: "readings",
      projectionKind: "telemetry",
      protocol: "telemetry",
      datasetVersion: {
        datasetId: "readings",
        versionId: "version-1",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      ontologyRevision: "ontology-1",
      projectionRevision: "projection-1",
      ownershipHash: "ownership-1",
    },
    target: { objectTypeId: "Device" },
    fixedBatchSize: 2,
  })
}

/** A commit's transaction that took the run's fence, holds it until released, then writes. */
async function holdFence(
  claim: ProjectionRunClaim,
  options: {
    readonly updatesRun?: boolean
    readonly write?: (runs: ProjectionRunStorage) => Promise<unknown>
  } = {}
) {
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  let fenced = () => {}
  const holding = new Promise<void>((resolve) => (fenced = resolve))

  const committed = storage.transaction(async (tx) => {
    await tx.projectionRuns!.lockForMaterialization(
      {
        id: claim.run.id,
        projectId: PROJECT,
        executionToken: token(claim),
        identity: claim.run.identity,
      },
      { updatesRun: options.updatesRun }
    )
    fenced()
    await released
    await options.write?.(tx.projectionRuns!)
  })
  await Promise.race([holding, committed])
  return { release, committed }
}

/** Another session's transaction that updates the run's row, and holds its lock until released. */
async function holdRow(claim: ProjectionRunClaim) {
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  let locked = () => {}
  const holding = new Promise<void>((resolve) => (locked = resolve))

  const committed = sql.begin(async (tx) => {
    await tx`
      UPDATE projection_runs SET available_at = available_at
      WHERE project_id = ${PROJECT} AND id = ${claim.run.id}
    `
    locked()
    await released
  })
  await Promise.race([holding, committed])
  return { release, committed }
}

/** `promise`'s value, or "still waiting" once `ms` have passed. */
async function within<T>(ms: number, promise: Promise<T>): Promise<T | "still waiting"> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<"still waiting">((resolve) => {
    timer = setTimeout(() => resolve("still waiting"), ms)
  })
  try {
    return await Promise.race([promise, bound])
  } finally {
    clearTimeout(timer)
  }
}

function token(claim: ProjectionRunClaim): string {
  return claim.execution.executionToken
}

/** Takes every connection of the storage's pool, until the returned call gives them back. */
async function holdPool(): Promise<() => void> {
  const pool = getPostgresStorageTestingAdapter(storage).sql
  const connections = await Promise.all(
    Array.from({ length: TEST_POOL_SIZE }, () => pool.reserve())
  )

  return () => {
    for (const connection of connections) connection.release()
  }
}
