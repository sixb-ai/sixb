import { describe, expect, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  defineSchedule,
  defineSync,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { createSixbApi, SixbServer } from "../../src/server"
import { createTestBrowserPolicy, onBranch } from "../helpers"

const erp = defineConnector("erp", { type: "sql", connect: () => ({}) })
const rawInvoices = defineDataset("raw.invoices", { schema: [col("id", "string")] })
const nightly = defineSchedule("nightly").cron("0 2 * * *")
const importInvoices = defineSync("import-invoices")
  .when(nightly)
  .from(erp)
  .read(() => [])
  .intoDataset(rawInvoices)

describe("schedule routes on a branch", () => {
  test("answer 409 for a schedule that starts a sync", async () => {
    const host = new SixbHost(
      await onBranch({
        id: "test-project",
        ontology: [],
        broker: new InMemoryBroker(),
        storage: new InMemoryStorage(),
        lakeStorage: new InMemoryLakeStorage(),
        blobStorage: new InMemoryBlobStorage(),
        queues: new InMemoryQueues(),
        connectors: [erp],
        datasets: [rawInvoices],
        syncs: [importInvoices],
        schedules: [nightly],
      })
    )
    const app = createSixbApi(
      new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
    )

    const response = await app.fetch(
      new Request("http://localhost/api/schedules/nightly/runs", { method: "POST" })
    )

    expect(response.status).toBe(409)
    expect(((await response.json()) as { error: string }).error).toContain(
      "schedule 'nightly' starts sync 'import-invoices'"
    )
    expect(await host.events.read({ limit: 10 })).toEqual([])
  })
})
