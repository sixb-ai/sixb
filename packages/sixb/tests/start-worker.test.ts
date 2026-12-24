import { afterEach, describe, expect, mock, spyOn, test } from "bun:test"
import {
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { LakeWorker } from "@sixb/lake-worker"
import { RenderWorker } from "@sixb/render-worker"
import { startWorker } from "../src/lib/start-worker"

const host = () =>
  new SixbHost({
    id: "start-worker",
    ontology: [],
    storage: new InMemoryStorage(),
    broker: new InMemoryBroker(),
    blobStorage: new InMemoryBlobStorage(),
    lakeStorage: new InMemoryLakeStorage(),
  })

afterEach(() => {
  mock.restore()
})

describe("startWorker", () => {
  test("runs every type it is given, each at its concurrency", async () => {
    const worker = await startWorker(host(), {
      types: ["lake", "render"],
      concurrency: { lake: 2, render: 3 },
    })

    expect(worker.running).toEqual([
      { type: "lake", concurrency: 2 },
      { type: "render", concurrency: 3 },
    ])
    await worker.stop()
  })

  // Reproduce: drop the `stop()` from its catch; the lake worker goes on, and holds the process.
  test("stops the types that started when one does not", async () => {
    const stopped = spyOn(LakeWorker.prototype, "stop")
    spyOn(RenderWorker.prototype, "start").mockRejectedValue(new Error("no sandbox"))

    const error = await startWorker(host(), { types: ["lake", "render"] }).catch(
      (failure: unknown) => failure
    )

    expect(String(error)).toContain("no sandbox")
    expect(stopped).toHaveBeenCalledTimes(1)
  })

  test("reports the type that gives up", async () => {
    const gaveUp = Promise.withResolvers<void>()
    spyOn(RenderWorker.prototype, "wait").mockReturnValue(gaveUp.promise)
    const worker = await startWorker(host(), { types: ["lake", "render"] })

    const failure = worker.waitForFailure().catch((error: unknown) => error)
    gaveUp.reject(new Error("restarted too often"))

    expect(String(await failure)).toContain("restarted too often")
    await worker.stop()
  })
})
