import { describe, expect, test } from "bun:test"
import {
  col,
  defineConnector,
  defineDataset,
  defineObjectType,
  definePipeline,
  definePipelineStep,
  defineProjection,
  defineSync,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  SixbHost,
} from "../src"
import { type AuthorizationContext, emptyGrantIndex } from "../src/authorization"
import {
  claimTestRun,
  createTestSixb,
  queueTestPipelineRun,
  queueTestProjectionRun,
  queueTestSyncRun,
  readLoggedEvents,
} from "../src/testing"

const projectId = "cancel-runs"

const orders = defineDataset("raw.orders", { schema: [col("id", "string")] })
const clean = defineDataset("clean.orders", { schema: [col("id", "string")] })
const Order = defineObjectType({
  id: "Order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true })],
})
const source = defineConnector("source", { type: "test", connect: async () => ({}) })
const ordersSync = defineSync("orders")
  .from(source)
  .read(() => [])
  .intoDataset(orders)
const ordersPipeline = definePipeline("orders").then(
  definePipelineStep("clean")
    .inputs({ orders })
    .output(clean)
    .run(async () => {})
)
const ordersProjection = defineProjection("orders", Order)
  .fromDataset(clean)
  .properties({ id: "id" })

function createScene(grants?: Partial<AuthorizationContext["grants"]>) {
  const storage = new InMemoryStorage()
  const host = new SixbHost({
    id: projectId,
    ontology: [Order],
    datasets: [orders, clean],
    connectors: [source],
    syncs: [ordersSync],
    pipelines: [ordersPipeline],
    projections: [ordersProjection],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })
  const sixb = createTestSixb(
    host,
    grants && {
      authorization: {
        principal: { type: "user", id: "ada" },
        groupIds: [],
        roleIds: [],
        grants: { ...emptyGrantIndex(), ...grants },
      },
    }
  )

  return {
    storage,
    sixb,
    finished: async () =>
      (await readLoggedEvents(storage, projectId)).filter(({ type }) => type.endsWith(".finished")),
    queueSync: (id: string) =>
      queueTestSyncRun(storage, {
        id,
        projectId,
        syncId: "orders",
        datasetId: orders.id,
        mode: "snapshot",
      }),
    queuePipeline: (id: string) =>
      queueTestPipelineRun(storage, { id, projectId, pipelineId: "orders" }),
    queueProjection: (id: string) =>
      queueTestProjectionRun(storage, {
        id,
        projectId,
        identity: {
          projectionId: "orders",
          projectionKind: "object",
          protocol: "replacement",
          datasetVersion: {
            datasetId: clean.id,
            versionId: id,
            createdAt: "2026-01-01T00:00:00.000Z",
          },
          ontologyRevision: "ontology-1",
          projectionRevision: "projection-1",
          ownershipHash: "ownership-1",
        },
        target: { objectTypeId: Order.id },
      }),
  }
}

describe("cancelling a run", () => {
  test("a sync run ends once, and says so with who asked", async () => {
    const { sixb, queueSync, finished } = createScene()
    await queueSync("run")

    const cancelled = await sixb.syncs.runs.cancel("run")

    const error = {
      code: "runtime.cancelled",
      details: { syncId: "orders", runId: "run", requested: true },
    }
    expect(cancelled).toMatchObject({
      outcome: "cancelled",
      run: { id: "run", status: "cancelled", error },
    })
    expect(await sixb.syncs.runs.cancel("run")).toMatchObject({ outcome: "ended" })
    expect(await finished()).toMatchObject([
      { type: "sync.run.finished", payload: { runId: "run", status: "cancelled", error } },
    ])
  })

  test("a pipeline run ends with the step it is at, told before the run", async () => {
    const { storage, sixb, queuePipeline, finished } = createScene()
    await queuePipeline("run")
    const { execution } = await claimTestRun(storage.pipelineRuns, { projectId, id: "run" })
    await storage.pipelineRuns.startStep({
      id: "run:step:1:clean",
      projectId,
      pipelineRunId: "run",
      pipelineId: "orders",
      stepId: "clean",
      datasetId: clean.id,
      mode: "snapshot",
      inputs: [],
      executionToken: execution.token,
    })

    expect(await sixb.pipelines.runs.cancel("run")).toMatchObject({ outcome: "cancelled" })

    expect(await finished()).toMatchObject([
      { type: "pipeline.run.step.finished", payload: { stepId: "clean", status: "cancelled" } },
      { type: "pipeline.run.finished", payload: { runId: "run", status: "cancelled" } },
    ])
  })

  test("a run the caller may not see is not there", async () => {
    const { storage, sixb, queueSync, queuePipeline, queueProjection } = createScene({})
    await queueSync("sync-run")
    await queuePipeline("pipeline-run")
    await queueProjection("projection-run")

    expect(await sixb.syncs.runs.cancel("sync-run")).toBeNull()
    expect(await sixb.pipelines.runs.cancel("pipeline-run")).toBeNull()
    expect(await sixb.projections.runs.cancel("projection-run")).toBeNull()

    const run = await storage.projectionRuns.getById({ projectId, id: "projection-run" })
    expect(run?.status).toBe("queued")
  })

  // Nobody starts a projection, so no grant of its own says who may stop one.
  test("a projection run takes the grant to manage the project's sources", async () => {
    const view = { "view:object": new Set([Order.id]) }
    const viewer = createScene(view)
    await viewer.queueProjection("run")
    const refused = await viewer.sixb.projections.runs.cancel("run").catch((error) => error)
    expect(String(refused)).toContain("not allowed to manage")

    const manager = createScene({ ...view, "manage:source": true })
    await manager.queueProjection("run")
    expect(await manager.sixb.projections.runs.cancel("run")).toMatchObject({
      outcome: "cancelled",
      run: { status: "cancelled", error: { code: "runtime.cancelled" } },
    })
  })
})
