import { afterEach, beforeEach, expect, test } from "bun:test"
import type { ProjectionRunClaim } from "@sixb/core/storage"
import { startTestProjectionRun } from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createPgClient, type SQL } from "../src/pg-client"
import { createTestStorage, disposeTestStorage, waitForLockWait } from "./helpers"

// A projection commit fences its run row FOR KEY SHARE, and migration 147 makes the row's
// execution token a key (README.md, "Run fences"). Removal proofs:
// - fence `FOR UPDATE` (or `FOR NO KEY UPDATE`) in `requireRunning`: the renewal waits for the
//   fenced commit, and the first test fails;
// - drop `idx_projection_runs_execution_key`: a token update is then a no-key update, which a
//   key-share lock lets through, and the second test fails.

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

  expect(renewed).toBe(true)
  fence.release()
  await fence.committed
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

async function startRun(): Promise<ProjectionRunClaim> {
  return startTestProjectionRun(storage, {
    projectId: PROJECT,
    id: "fenced-run",
    identity: {
      projectionId: "devices",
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

/** A commit's transaction that took the run's fence and holds it until released. */
async function holdFence(claim: ProjectionRunClaim) {
  let release = () => {}
  const released = new Promise<void>((resolve) => (release = resolve))
  let fenced = () => {}
  const holding = new Promise<void>((resolve) => (fenced = resolve))

  const committed = storage.transaction(async (tx) => {
    await tx.projectionRuns!.lockForMaterialization({
      id: claim.run.id,
      projectId: PROJECT,
      executionToken: token(claim),
      identity: claim.run.identity,
    })
    fenced()
    await released
  })
  await Promise.race([holding, committed])
  return { release, committed }
}

function token(claim: ProjectionRunClaim): string {
  return claim.execution.executionToken
}
