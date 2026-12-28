import { expect, test } from "bun:test"
import { runRunClaimStorageContractSuite } from "@sixb/core/testing"
import type { PostgresStorage } from "../src"
import { createPgClient } from "../src/pg-client"
import { createTestStorage, disposeTestStorage, type TestStorage, waitForLockWait } from "./helpers"

const connections = new WeakMap<PostgresStorage, TestStorage>()

runRunClaimStorageContractSuite("PostgresStorage run claims", {
  async createStorage() {
    const test = await createTestStorage()
    connections.set(test.storage, test)
    return test.storage
  },
  cleanup: disposeTestStorage,
  async forgetExecution(storage, table, id) {
    const { connectionString, schemaName } = connections.get(storage) as TestStorage
    const sql = createPgClient({ connectionString, schemaName, max: 1 })

    await sql.unsafe(
      `UPDATE ${table} SET execution_token = NULL, execution_lease_expires_at = NULL WHERE id = $1`,
      [id]
    )
    await sql.end()
  },
  async expireLease(storage, table, id, leaseExpiresAt) {
    const { connectionString, schemaName } = connections.get(storage) as TestStorage
    const sql = createPgClient({ connectionString, schemaName, max: 1 })

    await sql.unsafe(`UPDATE ${table} SET execution_lease_expires_at = $1 WHERE id = $2`, [
      leaseExpiresAt,
      id,
    ])
    await sql.end()
  },
})

const CLAIMS = {
  workflow_runs: {
    columns: "workflow_id, input, started_at",
    values: "'classify-thread', '{}', clock_timestamp()",
    claim: (storage: PostgresStorage) =>
      storage.workflowRuns.claimNext({
        projectId: "inbox",
        definitionHashes: new Map([["classify-thread", "hash"]]),
      }),
  },
  sync_runs: {
    columns: "sync_id, dataset_id, mode",
    values: "'pull-threads', 'threads', 'append'",
    claim: (storage: PostgresStorage) => storage.syncRuns.claimNext({ projectId: "inbox" }),
  },
} as const

// A claim's transaction may begin before the run it takes is ready: here the table's lock holds its
// read back while the run is queued. Reproduce: stamp the claim with `now()`, when the transaction
// began, instead of `clock_timestamp()`. The run is then recorded as started before it was queued,
// and a limit of one run at a time as broken.
test.each(["workflow_runs", "sync_runs"] as const)(
  "%s: a run never starts before what its claim saw",
  async (table) => {
    const { storage, connectionString, schemaName } = await createTestStorage()
    const sql = createPgClient({ connectionString, schemaName, max: 1 })
    const { columns, values, claim } = CLAIMS[table]

    try {
      // The row only: its execution is left out, which no claim reads.
      await sql.unsafe("SET session_replication_role = replica")
      await sql.unsafe("BEGIN")
      await sql.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`)
      const claiming = claim(storage)
      await waitForLockWait(connectionString, claiming)

      const [queued] = await sql.unsafe<{ queued_at: Date }[]>(
        `INSERT INTO ${table} (project_id, id, execution_id, status, attempt, queued_at, ${columns})
         VALUES ('inbox', 'run-1', 'execution-1', 'queued', 0, clock_timestamp(), ${values})
         RETURNING queued_at`
      )
      await sql.unsafe("COMMIT")

      const taken = await claiming
      expect(taken?.run.id).toBe("run-1")
      expect(Number(taken?.run.startedAt)).toBeGreaterThanOrEqual(Number(queued?.queued_at))
    } finally {
      await sql.end()
      await disposeTestStorage(storage)
    }
  }
)
