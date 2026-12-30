import { describe, expect, test } from "bun:test"
import {
  col,
  defineDataset,
  defineObjectType,
  defineProjection,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  SixbHost,
} from "@sixb/core"
import {
  getProjectionDispatchDescriptors,
  ProjectionRunDispatcher,
} from "@sixb/core/internal/projections"
import { createTestSixb } from "@sixb/core/testing"
import { LakeChangeFeed } from "../src/maintenance/passes/lake-change-feed"
import { projectionsPass } from "../src/maintenance/passes/projections-pass"

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { required: true, primary: true })],
})
const invoices = defineDataset("raw.invoices", { schema: [col("id", "string")] })
const invoiceProjection = defineProjection("invoice-projection", Invoice)
  .fromDataset(invoices)
  .properties({ id: "id" })
const InvoiceArchive = defineObjectType({
  id: "InvoiceArchive",
  name: "Invoice archive",
  properties: [prop("id", "string", { required: true, primary: true })],
})
const archiveProjection = defineProjection("invoice-archive-projection", InvoiceArchive)
  .fromDataset(invoices)
  .properties({ id: "id" })

function createScene(projections = [invoiceProjection]) {
  const storage = new InMemoryStorage()
  const lakeStorage = new InMemoryLakeStorage()
  const host = new SixbHost({
    id: "projection-reconciliation-tests",
    ontology: [Invoice, InvoiceArchive],
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    storage,
    lakeStorage,
    datasets: [invoices],
    projections,
  })
  const dispatcher = new ProjectionRunDispatcher(host)
  const lookups: string[] = []
  const feed = { failures: 0 }
  const createPass = (descriptors = getProjectionDispatchDescriptors(host)) => {
    const pass = projectionsPass({
      projectId: host.id,
      dispatcher,
      descriptors,
      feed: new LakeChangeFeed({
        projectId: host.id,
        freshForMs: 0,
        lakeStorage: {
          async listLatestVersionsSince(input) {
            if (feed.failures > 0) {
              feed.failures -= 1
              throw new Error("catalog unavailable")
            }
            return lakeStorage.listLatestVersionsSince(input)
          },
        },
      }),
      lakeStorage: {
        listVersions: (datasetId, limit) => lakeStorage.listVersions(datasetId, limit),
        getVersion: (datasetId, versionId) => lakeStorage.getVersion(datasetId, versionId),
        getLatestVersion(datasetId) {
          lookups.push(datasetId)
          return lakeStorage.getLatestVersion(datasetId)
        },
      },
    })

    return { run: (signal: AbortSignal) => pass.run(signal) }
  }

  return {
    host,
    feed,
    lookups,
    createPass,
    async commit(id: string) {
      await lakeStorage.createDataset(invoices)
      const write = await lakeStorage.beginWrite({ dataset: invoices, mode: "snapshot" })
      await write.writeRows([{ id }])
      return write.commit()
    },
    async runVersions() {
      const { runs } = await storage.projectionRuns.list({ projectId: host.id, order: "asc" })
      return runs.map((run) => ({
        versionId: run.identity.datasetVersion.versionId,
        status: run.status,
      }))
    },
  }
}

const signal = new AbortController().signal

describe("ProjectionDispatchReconciler", () => {
  test("dispatches a commit whose event was dropped and only reads the feed while idle", async () => {
    // Red check: skip the change-feed versions in reconcileTriggers; the commit is never admitted.
    const reconciliation = createScene()
    const pass = reconciliation.createPass()
    await pass.run(signal)

    const version = await reconciliation.commit("invoice-1")
    reconciliation.lookups.length = 0
    await pass.run(signal)
    await pass.run(signal)
    await pass.run(signal)

    expect(await reconciliation.runVersions()).toEqual([
      { versionId: version.versionId, status: "queued" },
    ])
    expect(reconciliation.lookups).toEqual([])
  })

  test("a restart admits the latest commit made while no orchestrator ran", async () => {
    const reconciliation = createScene()
    await reconciliation.createPass().run(signal)
    await reconciliation.commit("invoice-1")
    const latest = await reconciliation.commit("invoice-2")

    await reconciliation.createPass().run(signal)

    expect(await reconciliation.runVersions()).toEqual([
      { versionId: latest.versionId, status: "queued" },
    ])
  })

  // Red check: let `mayRunAgain` answer true for every cancelled run, and the restart queues it again.
  test("a restart leaves a run that someone cancelled, and starts one that lost its worker", async () => {
    const reconciliation = createScene()
    await reconciliation.commit("invoice-1")
    await reconciliation.createPass().run(signal)
    const { storage, id: projectId } = reconciliation.host
    const runs = storage.projectionRuns!
    const [run] = (await runs.list({ projectId })).runs
    await createTestSixb(reconciliation.host).projections.runs.cancel(run!.id)

    await reconciliation.createPass().run(signal)
    expect((await reconciliation.runVersions()).map(({ status }) => status)).toEqual(["cancelled"])

    const next = await reconciliation.commit("invoice-2")
    await reconciliation.createPass().run(signal)
    const lost = (await runs.list({ projectId })).runs.find(({ status }) => status === "queued")
    await runs.cancel({
      projectId,
      id: lost!.id,
      cancelledAt: new Date(),
      error: {
        code: "runtime.cancelled",
        message: "Execution was cancelled.",
        retryable: false,
        at: new Date().toISOString(),
      },
    })
    await reconciliation.createPass().run(signal)
    expect((await reconciliation.runVersions()).slice(1)).toEqual([
      { versionId: next.versionId, status: "cancelled" },
      { versionId: next.versionId, status: "queued" },
    ])
  })

  test("looks a dataset up once for every projection that reads it", async () => {
    // Red check: look each projection's dataset up on its own; the restart reads it twice.
    const reconciliation = createScene([invoiceProjection, archiveProjection])
    const version = await reconciliation.commit("invoice-1")

    await reconciliation.createPass().run(signal)

    expect(reconciliation.lookups).toEqual([invoices.id])
    expect(await reconciliation.runVersions()).toEqual([
      { versionId: version.versionId, status: "queued" },
      { versionId: version.versionId, status: "queued" },
    ])
  })

  test("keeps reconciling while the change feed fails", async () => {
    // Red check: treat lookups made without a feed read as verified; the second commit is missed.
    const reconciliation = createScene()
    const first = await reconciliation.commit("invoice-1")
    const pass = reconciliation.createPass()
    reconciliation.feed.failures = 1
    await pass.run(signal).catch((error) => error)
    expect(await reconciliation.runVersions()).toEqual([
      { versionId: first.versionId, status: "queued" },
    ])

    const second = await reconciliation.commit("invoice-2")
    await pass.run(signal)

    expect(await reconciliation.runVersions()).toContainEqual({
      versionId: second.versionId,
      status: "queued",
    })
  })
})
