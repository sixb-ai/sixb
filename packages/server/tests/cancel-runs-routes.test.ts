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
} from "@sixb/core"
import { emptyGrantIndex, type GrantIndex } from "@sixb/core/internal/authorization"
import { bindRequestExecution } from "@sixb/core/internal/request-execution"
import {
  claimTestRun,
  queueTestPipelineRun,
  queueTestProjectionRun,
  queueTestSyncRun,
} from "@sixb/core/testing"
import { Elysia } from "elysia"
import { registerPipelineRoutes } from "../src/routes/pipelines"
import { registerProjectionRoutes } from "../src/routes/projections"
import { registerRunRoutes } from "../src/routes/runs"
import { registerSyncRoutes } from "../src/routes/syncs"

const projectId = "cancel-routes"
const raw = defineDataset("raw.orders", { schema: [col("id", "string")] })
const Order = defineObjectType({
  id: "Order",
  name: "Order",
  properties: [prop("id", "string", { required: true, primary: true })],
})
const source = defineConnector("source", { type: "test", connect: async () => ({}) })

async function createScene(grants?: Partial<GrantIndex>) {
  const storage = new InMemoryStorage()
  const host = new SixbHost({
    id: projectId,
    ontology: [Order],
    connectors: [source],
    datasets: [raw],
    syncs: [
      defineSync("orders")
        .from(source)
        .read(() => [])
        .intoDataset(raw),
    ],
    pipelines: [
      definePipeline("orders").then(
        definePipelineStep("clean")
          .inputs({ raw })
          .output(raw)
          .run(async () => {})
      ),
    ],
    projections: [defineProjection("orders", Order).fromDataset(raw).properties({ id: "id" })],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
  })

  const app = new Elysia()
  app.derive(({ request }) => ({
    sixb: bindRequestExecution(host, {
      request,
      authorization: grants
        ? {
            type: "principal",
            context: {
              principal: { type: "user", id: "ada" },
              groupIds: [],
              roleIds: [],
              grants: { ...emptyGrantIndex(), ...grants },
            },
          }
        : { type: "disabled" },
    }),
  }))
  registerSyncRoutes(app, host)
  registerPipelineRoutes(app, host)
  registerProjectionRoutes(app, host)
  registerRunRoutes(app)

  await queueTestSyncRun(storage, {
    id: "sync-run",
    projectId,
    syncId: "orders",
    datasetId: raw.id,
    mode: "snapshot",
  })
  await queueTestPipelineRun(storage, { id: "pipeline-run", projectId, pipelineId: "orders" })
  await queueTestProjectionRun(storage, {
    id: "projection-run",
    projectId,
    identity: {
      projectionId: "orders",
      projectionKind: "object",
      protocol: "replacement",
      datasetVersion: {
        datasetId: raw.id,
        versionId: "version",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      ontologyRevision: "ontology-1",
      projectionRevision: "projection-1",
      ownershipHash: "ownership-1",
    },
    target: { objectTypeId: Order.id },
  })

  const call = async (path: string, method = "GET") => {
    const response = await app.handle(new Request(`http://localhost/api/${path}`, { method }))
    return { status: response.status, body: await response.json() }
  }
  return {
    storage,
    get: (path: string) => call(path),
    cancel: (kind: "sync" | "pipeline" | "projection", id = `${kind}-run`) =>
      call(`${kind}-runs/${id}/cancel`, "POST"),
    retry: (id: string) => call(`projection-runs/${id}/retry`, "POST"),
  }
}

describe("cancelling a run", () => {
  test.each(["sync", "pipeline", "projection"] as const)(
    "a %s run answers with itself, cancelled, however often it is asked",
    async (kind) => {
      const { cancel } = await createScene()

      for (const _ of [1, 2]) {
        expect(await cancel(kind)).toMatchObject({
          status: 200,
          body: {
            id: `${kind}-run`,
            status: "cancelled",
            finishedAt: expect.any(String),
            error: { code: "runtime.cancelled" },
          },
        })
      }
      expect(await cancel(kind, "missing")).toMatchObject({ status: 404 })
    }
  )

  test("a run that ended, or that is saving its rows, is refused", async () => {
    const { storage, cancel } = await createScene()
    const { execution } = await claimTestRun(storage.syncRuns, { projectId, id: "sync-run" })
    const run = { projectId, id: "sync-run", executionToken: execution.token, rowsRead: 0 }
    await storage.syncRuns.prepareCommit(run)

    expect(await cancel("sync")).toEqual({
      status: 409,
      body: { error: "Sync run is saving its rows, so it can no longer be cancelled" },
    })

    await storage.syncRuns.finish({ ...run, status: "succeeded" })
    expect(await cancel("sync")).toEqual({
      status: 400,
      body: { error: "Sync run is already succeeded" },
    })
  })

  test("a projection that applies only what changed says how many changes it read", async () => {
    const { storage, get } = await createScene()
    const { run, execution } = await claimTestRun(storage.projectionRuns, {
      projectId,
      id: "projection-run",
    })
    await storage.projectionRuns.update({
      projectId,
      id: run.id,
      executionToken: execution.token,
      identity: run.identity,
      progress: { sourceChangesRead: 500 },
    })

    const { runs } = (await get("runs/active")).body as { runs: readonly { id: string }[] }
    expect(runs.find(({ id }) => id === run.id)).toMatchObject({ rowsRead: 500 })
  })

  // Whoever sees a projection's runs may not be who can stop them, so what lists them says which.
  test("the lists say which runs the caller may cancel", async () => {
    const grants: Partial<GrantIndex> = {
      "run:sync": new Set(["orders"]),
      "view:object": new Set([Order.id]),
    }
    const cancellable = async ({ get }: Awaited<ReturnType<typeof createScene>>) => {
      const active = await get("runs/active")
      const projections = await get("projection-runs")
      return {
        active: Object.fromEntries(
          active.body.runs.map((run: { id: string; canCancel: boolean }) => [run.id, run.canCancel])
        ),
        projections: projections.body.canCancel,
      }
    }

    const viewer = await createScene(grants)
    expect(await cancellable(viewer)).toEqual({
      active: { "sync-run": true, "projection-run": false },
      projections: false,
    })
    expect(await viewer.cancel("sync")).toMatchObject({ status: 200 })
    expect(await viewer.cancel("projection")).toMatchObject({ status: 403 })
    expect(await viewer.cancel("pipeline")).toMatchObject({ status: 404 })

    const manager = await createScene({ ...grants, "manage:source": true })
    expect(await cancellable(manager)).toEqual({
      active: { "sync-run": true, "projection-run": true },
      projections: true,
    })
    expect(await manager.cancel("projection")).toMatchObject({ status: 200 })
  })
})

// What a retry does is the projection worker's to prove (`retry-run.test.ts`).
describe("retrying a projection run", () => {
  test("takes the grant that cancels it, and a run that did not succeed", async () => {
    const viewer = await createScene({ "view:object": new Set([Order.id]) })
    expect(await viewer.retry("projection-run")).toMatchObject({ status: 403 })

    const { retry } = await createScene()
    expect(await retry("projection-run")).toMatchObject({
      status: 409,
      body: { error: expect.stringContaining("it is queued") },
    })
    expect(await retry("missing")).toMatchObject({ status: 404 })
  })
})
