import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  definePipeline,
  definePipelineStep,
  defineSync,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "../src"
import { summarizeRunDay } from "../src/runs/day"
import type { RunSpan, RunSpanStatus } from "../src/storage"
import {
  claimTestRun,
  createTestSixb,
  queueTestPipelineRun,
  queueTestSyncRun,
  startTestPipelineRun,
  startTestSyncRun,
} from "../src/testing"

const at = (time: string) => new Date(`2026-05-16T${time}:00.000Z`)

function span(
  definitionId: string,
  status: RunSpanStatus,
  from: string,
  to?: string,
  connectionId?: string
): RunSpan {
  return {
    id: `${definitionId}-${connectionId ? `${connectionId}-` : ""}${from}`,
    definitionId,
    status,
    startedAt: at(from),
    ...(to === undefined ? {} : { finishedAt: at(to) }),
    ...(connectionId === undefined ? {} : { connectionId }),
  }
}

describe("a definition's day", () => {
  test("joins runs of one status less than ten minutes apart, across another's", () => {
    const [day] = summarizeRunDay([
      span("orders", "succeeded", "09:05", "09:06"),
      span("orders", "succeeded", "09:00", "09:01"),
      span("orders", "failed", "09:10", "09:11"),
      span("orders", "succeeded", "09:15", "09:16"),
      span("orders", "succeeded", "09:26", "09:27"),
    ])

    expect(day).toMatchObject({
      definitionId: "orders",
      total: 5,
      failed: 1,
      latest: { status: "succeeded", startedAt: at("09:26"), finishedAt: at("09:27") },
    })
    expect(day?.marks).toEqual([
      { from: at("09:00"), to: at("09:16"), status: "succeeded", runs: 3 },
      { from: at("09:10"), to: at("09:11"), status: "failed", runs: 1 },
      { from: at("09:26"), to: at("09:27"), status: "succeeded", runs: 1 },
    ])
  })

  test("keeps each run that has not ended a mark of its own", () => {
    const [day] = summarizeRunDay([
      span("orders", "running", "09:00", undefined, "ada"),
      span("orders", "running", "09:01", undefined, "grace"),
    ])

    expect(day?.marks).toEqual([
      { from: at("09:00"), status: "running", runs: 1 },
      { from: at("09:01"), status: "running", runs: 1 },
    ])
  })

  test("says how long a run usually takes from three that succeeded", () => {
    const [invoices, orders] = summarizeRunDay([
      span("orders", "succeeded", "09:00", "09:02"),
      span("orders", "succeeded", "10:00", "10:30"),
      span("orders", "succeeded", "11:00", "11:03"),
      span("orders", "failed", "12:00", "12:50"),
      span("invoices", "succeeded", "09:00", "09:02"),
      span("invoices", "succeeded", "10:00", "10:02"),
    ])

    expect(orders?.usualMs).toBe(3 * 60_000)
    expect(invoices).not.toHaveProperty("usualMs")
  })

  test("is failing since the first failure after the last success", () => {
    const failures = [
      span("orders", "failed", "08:00", "08:01"),
      span("orders", "succeeded", "09:00", "09:01"),
      span("orders", "failed", "10:00", "10:01"),
      span("orders", "failed", "11:00", "11:01"),
      span("orders", "cancelled", "12:00", "12:01"),
      span("orders", "running", "13:00"),
    ]

    expect(summarizeRunDay(failures)[0]?.failing).toEqual({
      since: at("10:00"),
      inARow: 2,
      runId: "orders-11:00",
    })
    expect(
      summarizeRunDay([...failures, span("orders", "succeeded", "14:00", "14:01")])[0]
    ).not.toHaveProperty("failing")
  })

  test("follows each account of a sync on its own", () => {
    const [day] = summarizeRunDay([
      span("mail", "failed", "09:00", "09:01", "ada"),
      span("mail", "failed", "10:00", "10:01", "ada"),
      span("mail", "succeeded", "10:02", "10:03", "grace"),
    ])

    expect(day?.failing).toEqual({ since: at("09:00"), inARow: 2, runId: "mail-ada-10:00" })
  })
})

const orders = defineDataset("raw.orders", { schema: [col("id", "string")] })
const clean = defineDataset("clean.orders", { schema: [col("id", "string")] })
const report = defineDataset("report.orders", { schema: [col("id", "string")] })
const source = defineConnector("source", { type: "test", connect: async () => ({}) })
const ordersSync = defineSync("orders")
  .from(source)
  .read(() => [])
  .intoDataset(orders)
const ordersPipeline = definePipeline("orders")
  .then(
    definePipelineStep("clean")
      .inputs({ orders })
      .output(clean)
      .run(async () => {})
  )
  .then(
    definePipelineStep("report")
      .inputs({ clean })
      .output(report)
      .run(async () => {})
  )

const projectId = "test-project"

function createRuns() {
  const storage = new InMemoryStorage()
  const host = new SixbHost({
    id: projectId,
    ontology: [],
    datasets: [orders, clean, report],
    syncs: [ordersSync],
    pipelines: [ordersPipeline],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
  return { storage, runs: createTestSixb(host).runs }
}

/** A sync run that starts and ends at these times. */
async function syncRan(
  storage: InMemoryStorage,
  id: string,
  from: Date,
  to: Date,
  syncId = "orders"
) {
  setSystemTime(from)
  await queueTestSyncRun(storage, {
    id,
    projectId,
    syncId,
    datasetId: orders.id,
    mode: "snapshot",
  })
  const { execution } = await claimTestRun(storage.syncRuns, { projectId, id })
  setSystemTime(to)
  await storage.syncRuns.finish({
    projectId,
    id,
    executionToken: execution.token,
    status: "succeeded",
    rowsRead: 0,
    finishedAt: to,
  })
}

describe("sixb.runs", () => {
  afterEach(() => {
    setSystemTime()
  })

  test("a run still going from before the day is in it, with how long one usually takes", async () => {
    const { storage, runs } = createRuns()
    const day = (date: number, minute = 0) => new Date(Date.UTC(2026, 4, date, 6, minute))
    for (const [date, minutes] of [
      [10, 2],
      [11, 9],
      [12, 3],
    ] as const) {
      await syncRan(storage, `run-${date}`, day(date), day(date, minutes))
    }
    await syncRan(storage, "run-removed", day(15, 30), day(15, 31), "removed")
    setSystemTime(day(14))
    await startTestSyncRun(storage, {
      id: "run-slow",
      projectId,
      syncId: "orders",
      datasetId: orders.id,
      mode: "snapshot",
    })

    setSystemTime(day(16))
    // The run of a sync the project no longer defines is left out.
    expect(await runs.day("sync")).toEqual({
      from: day(15),
      to: day(16),
      definitions: [
        {
          definitionId: "orders",
          total: 1,
          failed: 0,
          usualMs: 3 * 60_000,
          latest: { status: "running", startedAt: day(14) },
          marks: [{ from: day(14), status: "running", runs: 1 }],
        },
      ],
    })
    expect((await runs.day("pipeline")).definitions).toEqual([])
  })

  // Removal proof: list a kind's statuses together. The newest hundred are all queued.
  test("lists the run that a long queue waits for", async () => {
    const { storage, runs } = createRuns()
    setSystemTime(at("08:00"))
    await startTestPipelineRun(storage, { id: "running", projectId, pipelineId: "orders" })
    setSystemTime(at("09:00"))
    for (let count = 0; count < 101; count++) {
      await queueTestPipelineRun(storage, {
        id: `queued-${count}`,
        projectId,
        pipelineId: "orders",
      })
    }

    const active = await runs.active()
    expect(active.total).toBe(102)
    expect(active.runs).toHaveLength(101)
    expect(active.runs[0]).toMatchObject({ id: "running", status: "running" })
  })

  test("lists what runs before what waits for its turn, with the step a pipeline is at", async () => {
    const { storage, runs } = createRuns()
    setSystemTime(at("09:00"))
    await startTestPipelineRun(storage, { id: "pipe-1", projectId, pipelineId: "orders" })
    for (const stepId of ["clean", "report"]) {
      await storage.pipelineRuns.startStep({
        id: `pipe-1-${stepId}`,
        projectId,
        pipelineRunId: "pipe-1",
        pipelineId: "orders",
        stepId,
        datasetId: `${stepId}.orders`,
        mode: "snapshot",
        inputs: [],
      })
    }
    setSystemTime(at("09:01"))
    await queueTestPipelineRun(storage, { id: "pipe-2", projectId, pipelineId: "orders" })
    setSystemTime(at("08:00"))
    await startTestSyncRun(storage, {
      id: "sync-1",
      projectId,
      syncId: "orders",
      datasetId: orders.id,
      mode: "snapshot",
    })

    expect(await runs.active()).toEqual({
      total: 3,
      runs: [
        {
          kind: "pipeline",
          id: "pipe-1",
          definitionId: "orders",
          status: "running",
          startedAt: at("09:00"),
          step: { number: 2, total: 2 },
          canCancel: true,
        },
        {
          kind: "sync",
          id: "sync-1",
          definitionId: "orders",
          status: "running",
          startedAt: at("08:00"),
          canCancel: true,
        },
        {
          kind: "pipeline",
          id: "pipe-2",
          definitionId: "orders",
          status: "queued",
          startedAt: at("09:01"),
          canCancel: true,
        },
      ],
    })
  })
})
