import { runJobStorageContractSuite } from "@sixb/core/testing"
import { SqliteStorage } from "../src"
import type { SqliteJobStorage } from "../src/job-storage"
import { getSqliteStorageTestingAdapter } from "../src/testing"

const storages = new Map<SqliteJobStorage, SqliteStorage>()

/** Every time a job holds, moved back by `ms`, in the ISO text the store writes. */
const TIMES = [
  "available_at",
  "execution_lease_expires_at",
  "replacement_available_at",
  "finished_at",
]

runJobStorageContractSuite("SqliteJobStorage", {
  createStorage: () => {
    const storage = new SqliteStorage()
    storages.set(storage.jobs, storage)
    return storage.jobs
  },
  cleanup: (jobs) => {
    storages.get(jobs)?.close()
    storages.delete(jobs)
  },
  elapse: (jobs, ms) => {
    const storage = storages.get(jobs)
    if (!storage) throw new Error("[Test] Unknown job storage.")

    const moved = TIMES.map(
      (column) =>
        `${column} = strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '-' || (?1 / 1000.0) || ' seconds')`
    )
    getSqliteStorageTestingAdapter(storage)
      .db.query(`UPDATE jobs SET ${moved.join(", ")}`)
      .run(ms)
  },
})
