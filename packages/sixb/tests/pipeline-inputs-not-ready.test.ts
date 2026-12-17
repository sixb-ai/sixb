import { expect, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  definePipeline,
  definePipelineStep,
  defineSchedule,
  defineSync,
  events,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { createTestSixb } from "@sixb/core/testing"
import { startSixbRuntime } from "../src/lib/runtime"

const source = defineConnector("source", {
  type: "sql",
  connect: () => ({}),
})

const customers = defineDataset("raw.customers", { schema: [col("id", "string")] })
const tickets = defineDataset("raw.tickets", { schema: [col("id", "string")] })
const counts = defineDataset("report.counts", {
  schema: [col("customers", "int64"), col("tickets", "int64")],
})

async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const value = await read()
    if (ready(value)) return value
    await Bun.sleep(10)
  }
  throw new Error("[Test] Timed out waiting for the pipeline runs.")
}

// A fresh project: the schedule on one input fires before the other input's first sync. Before,
// that run failed for good. To watch it fail, drop the `findUnreadyInputs` check from
// `runPipelineJob`: the first run fails instead of ending not ready.
test("a pipeline triggered before an input has a version waits for it, then runs on its trigger", async () => {
  const importCustomers = defineSync("import-customers")
    .from(source)
    .read(() => [{ id: "c1" }])
    .intoDataset(customers)
  const importTickets = defineSync("import-tickets")
    .from(source)
    .read(() => [{ id: "t1" }, { id: "t2" }])
    .intoDataset(tickets)
  const customersUpdated = defineSchedule("customers-updated").on(
    events.dataset(customers).updated()
  )
  const ticketsUpdated = defineSchedule("tickets-updated").on(events.dataset(tickets).updated())
  const pipeline = definePipeline("count-support")
    .when(customersUpdated)
    .when(ticketsUpdated)
    .then(
      definePipelineStep("count")
        .inputs({ customers, tickets })
        .output(counts)
        .run(async ({ inputs, output }) => {
          let customerCount = 0
          for await (const _row of inputs.customers.readRows()) customerCount += 1
          let ticketCount = 0
          for await (const _row of inputs.tickets.readRows()) ticketCount += 1
          await output.writeRows([{ customers: customerCount, tickets: ticketCount }])
        })
    )
  const failures: unknown[] = []
  const host = new SixbHost({
    id: "pipeline-inputs-not-ready",
    ontology: [],
    connectors: [source],
    datasets: [customers, tickets, counts],
    syncs: [importCustomers, importTickets],
    schedules: [customersUpdated, ticketsUpdated],
    pipelines: [pipeline],
    lakeStorage: new InMemoryLakeStorage(),
    storage: new InMemoryStorage(),
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    onError: (error) => {
      failures.push(error)
    },
  })
  const sixb = createTestSixb(host)
  const runtime = await startSixbRuntime(host, { cohostWorkers: true })
  const listRuns = () =>
    host.storage.pipelineRuns!.list({ projectId: host.id, pipelineId: pipeline.id })
  const ended = ({ status }: { readonly status: string }) =>
    status !== "queued" && status !== "running"

  try {
    await sixb.syncs.request({ syncId: importCustomers.id })
    const first = await waitFor(listRuns, ({ runs }) => runs.some(ended))

    expect(first.runs).toHaveLength(1)
    expect(first.runs[0]).toMatchObject({
      status: "cancelled",
      error: {
        code: "pipeline.inputs_not_ready",
        details: { datasetIds: [tickets.id] },
      },
    })

    await sixb.syncs.request({ syncId: importTickets.id })
    const second = await waitFor(listRuns, ({ runs }) => runs.filter(ended).length === 2)

    expect(second.runs.map(({ status }) => status).sort()).toEqual(["cancelled", "succeeded"])
    const rows = []
    for await (const row of host.lakeStorage.readRows({ datasetId: counts.id })) rows.push(row)
    expect(rows).toEqual([{ customers: 1, tickets: 2 }])
    expect(failures).toEqual([])
  } finally {
    await runtime.stop()
  }
})
