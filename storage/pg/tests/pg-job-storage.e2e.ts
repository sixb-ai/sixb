import { runJobStorageContractSuite } from "@sixb/core/testing"
import { createPgClient } from "../src/pg-client"
import type { PgJobStorage } from "../src/pg-job-storage"
import { createTestStorage, disposeTestStorage, type TestStorage } from "./helpers"

const storages = new Map<PgJobStorage, TestStorage>()

/** Every time a job holds, moved back by `ms`: the database's clock is not the test's to move. */
const TIMES = [
  "available_at",
  "execution_lease_expires_at",
  "replacement_available_at",
  "finished_at",
]

runJobStorageContractSuite("PgJobStorage", {
  createStorage: async () => {
    const test = await createTestStorage()
    storages.set(test.storage.jobs, test)
    return test.storage.jobs
  },
  cleanup: async (jobs) => {
    const test = storages.get(jobs)
    if (!test) return
    storages.delete(jobs)
    await disposeTestStorage(test.storage)
  },
  elapse: async (jobs, ms) => {
    const test = storages.get(jobs)
    if (!test) throw new Error("[Test] Unknown job storage.")

    const sql = createPgClient({
      connectionString: test.connectionString,
      schemaName: test.schemaName,
      max: 1,
    })
    try {
      const moved = TIMES.map((column) => `${column} = ${column} - $1 * interval '1 millisecond'`)
      await sql.unsafe(`UPDATE jobs SET ${moved.join(", ")}`, [ms])
    } finally {
      await sql.end()
    }
  },
})
