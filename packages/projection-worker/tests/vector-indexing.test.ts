import { expect, spyOn, test } from "bun:test"
import {
  col,
  defineDataset,
  defineObjectType,
  defineProjection,
  type EmbeddingModel,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  prop,
  SixbHost,
} from "@sixb/core"
import { ProjectionRunDispatcher } from "@sixb/core/internal/projections"
import { JobWorker } from "@sixb/core/internal/workers"
import { createTestSixb } from "@sixb/core/testing"
import { InMemoryJobStorage } from "../../core/src/storage/jobs"
import { ProjectionWorker, vectorIndexingJobHandlers } from "../src"

async function waitFor<T>(read: () => Promise<T>, accept: (value: T) => boolean) {
  const deadline = Date.now() + 2000
  for (;;) {
    const value = await read()
    if (accept(value)) return value
    if (Date.now() > deadline) throw new Error("Timed out")
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

test("projection completion is independent of inference; vector jobs maintain vectors", async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let calls = 0
  const sizes: number[] = []
  const model: EmbeddingModel = {
    providerId: "test",
    modelId: "embedding",
    definition: { kind: "embedding", providerId: "test", modelId: "embedding", dimensions: 2 },
    batching: { maxInputs: 32, maxInputBytes: 8192, maxTotalInputBytes: 32768 },
    async embed({ texts }) {
      sizes.push(texts.length)
      calls++
      entered.resolve()
      await release.promise
      return { vectors: texts.map(() => [1, 0]), usage: { inputTokens: 10 } }
    },
  }
  const Product = defineObjectType({
    id: "Product",
    name: "Product",
    properties: [
      prop("id", "string", { primary: true, required: true }),
      prop("description", "string"),
    ],
    search: { vectors: { content: { source: ["description"], model } } },
  })
  const dataset = defineDataset("products", {
    schema: [col("id", "string"), col("description", "string")],
  })
  const projection = defineProjection("products", Product)
    .fromDataset(dataset)
    .properties({ id: "id", description: "description" })
  const storage = new InMemoryStorage()
  const lakeStorage = new InMemoryLakeStorage()
  const host = new SixbHost({
    id: "worker-indexing",
    ontology: [Product],
    datasets: [dataset],
    projections: [projection],
    models: { embedding: [model] },
    storage,
    lakeStorage,
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
  })
  const worker = new ProjectionWorker(host)
  // Storage hands out a proxy of its job store, so the store's own method is watched.
  const put = spyOn(InMemoryJobStorage.prototype, "put")
  const asked = () => put.mock.calls.filter(([job]) => job.kind === "vector.index").length
  // A job worker looks at once as it starts, and then each second: one starts per wave of work.
  let jobs: JobWorker | undefined
  const runJobs = async () => {
    await jobs?.stop()
    jobs = new JobWorker({
      projectId: host.id,
      jobs: storage.jobs,
      kinds: vectorIndexingJobHandlers(host),
    })
    await jobs.start()
  }
  try {
    await lakeStorage.createDataset(dataset)
    const write = await lakeStorage.beginWrite({
      dataset,
      mode: "snapshot",
      producer: { kind: "sync", id: "test", runId: "sync" },
    })
    await write.writeRows([
      { id: "p", description: "first" },
      { id: "q", description: "second" },
    ])
    const version = await write.commit({ commitMessage: "test" })
    await new ProjectionRunDispatcher(host).dispatch({
      projectionId: projection.id,
      datasetVersion: {
        datasetId: version.datasetId,
        versionId: version.versionId,
        createdAt: version.createdAt.toISOString(),
      },
    })
    await worker.start()
    const runs = await waitFor(
      () => storage.projectionRuns.list({ projectId: host.id }),
      (list) => list.runs[0]?.status === "succeeded"
    )
    expect(runs.runs).toHaveLength(1)
    await waitFor(
      async () => asked(),
      (n) => n === 1
    )
    await runJobs()
    await entered.promise
    expect(
      await storage.ontology.vectors!.list({
        projectId: host.id,
        ref: { objectTypeId: "Product", primaryId: "p" },
      })
    ).toHaveLength(0)
    release.resolve()
    await waitFor(
      () =>
        storage.ontology.vectors!.list({
          projectId: host.id,
          ref: { objectTypeId: "Product", primaryId: "p" },
        }),
      (entries) => entries.length === 1
    )
    expect(calls).toBe(1)
    expect(sizes).toEqual([2])
    // A winning managed edit uses the same materializer hook as projections.
    await createTestSixb(host)
      .objects(Product)
      .upsert({ properties: { id: "p", description: "second" } })
    await waitFor(
      async () => asked(),
      (n) => n === 2
    )
    await runJobs()
    await waitFor(
      async () => calls,
      (n) => n === 2
    )
    await waitFor(
      () =>
        storage.ontology.vectors!.list({
          projectId: host.id,
          ref: { objectTypeId: "Product", primaryId: "p" },
        }),
      (entries) => entries.length === 1
    )
    expect(sizes).toEqual([2, 1])
  } finally {
    release.resolve()
    put.mockRestore()
    await jobs?.stop()
    await worker.stop()
    await host.closeBroker()
  }
})
