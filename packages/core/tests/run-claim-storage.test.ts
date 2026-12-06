import { InMemoryStorage } from "@sixb/core"
import type { RunTable } from "../src/testing"
import { runRunClaimStorageContractSuite } from "../src/testing"

/** A run row as the in-memory stores keep it. */
interface RunRow {
  readonly execution?: { readonly token: string; readonly leaseExpiresAt: Date }
}

/** The in-memory stores' rows, reached to leave what only time or an older version could write. */
function runRow(storage: InMemoryStorage, table: RunTable, id: string) {
  const runs = {
    sync_runs: storage.syncRuns,
    pipeline_runs: storage.pipelineRuns,
    workflow_runs: storage.workflowRuns,
  }[table] as unknown as { rows?: Map<string, RunRow>; runs?: Map<string, RunRow> }
  const rows = (runs.rows ?? runs.runs) as Map<string, RunRow>
  const key = `run-claim-contract:${id}`

  return { row: rows.get(key) as RunRow, set: (row: RunRow) => rows.set(key, row) }
}

runRunClaimStorageContractSuite("InMemoryStorage run claims", {
  createStorage: () => new InMemoryStorage(),
  forgetExecution(storage, table, id) {
    const { row, set } = runRow(storage, table, id)
    set({ ...row, execution: undefined })
  },
  expireLease(storage, table, id, leaseExpiresAt) {
    const { row, set } = runRow(storage, table, id)
    if (!row.execution) throw new Error(`[SixbTest] Run '${id}' holds no lease to expire.`)
    set({ ...row, execution: { ...row.execution, leaseExpiresAt } })
  },
})
