import { expect, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  defineSync,
  InMemoryBlobStorage,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { createTestSixb } from "@sixb/core/testing"
import { onBranch } from "../../../core/tests/helpers/branchable"
import { SyncWorker } from "../../src"

// The sync worker on a branch, in a process on it as production starts one:
// `tests/on-branch.test.ts` runs this file.

const tickets = defineDataset("raw.tickets", { schema: [col("id", "string")] })

// Guard check: call `connector(definition)` for a static source in `createConnectorRuntime`
// (core, `connectors/execution.ts`): the sync's client is refused, and its run fails. Drop
// `refuseOnBranch` from `ConnectorService.connect`: the last call reaches the till.
test("on a branch, a sync reads its connector, which nothing else may call", async () => {
  const till = defineConnector("till", {
    type: "rest",
    connect: () => ({ tickets: () => [{ id: "t1" }, { id: "t2" }] }),
  })
  const importTickets = defineSync("import-tickets", { mode: "append" })
    .from(till)
    .read((client) => client.tickets())
    .intoDataset(tickets)
  const host = new SixbHost(
    await onBranch({
      id: "sync-worker-tests",
      ontology: [],
      storage: new InMemoryStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
      connectors: [till],
      datasets: [tickets],
      syncs: [importTickets],
    })
  )
  expect(host.branch).not.toBeNull()
  const sixb = createTestSixb(host)

  const worker = new SyncWorker(host)
  await worker.start()
  try {
    const { runs } = await sixb.syncs.request({ syncId: importTickets.id })
    let run = await sixb.syncs.runs.getById(runs[0]!.runId)
    for (let turn = 0; turn < 20_000 && run?.finishedAt === undefined; turn += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      run = await sixb.syncs.runs.getById(runs[0]!.runId)
    }
    expect(run).toMatchObject({ status: "succeeded", rowsRead: 2 })
  } finally {
    await worker.stop()
  }

  const refused = await sixb.connector(till).catch((error: unknown) => error)
  expect(String(refused)).toContain("connector 'till' is not called on a branch, but by a sync")
})
