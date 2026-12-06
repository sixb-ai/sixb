import { afterEach, describe, expect, jest, spyOn, test } from "bun:test"
import {
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { bindRequestExecution } from "@sixb/core/internal/request-execution"
import { JobWorker } from "@sixb/core/internal/workers"
import type { VideoModel } from "@sixb/core/models"
import type { ClaimedJob, PutJobInput, Storage } from "@sixb/core/storage"
import { MAX_VIDEO_CHECK_ATTEMPTS } from "../src/delivery-policy"
import { type AgentJobHost, agentJobHandlers } from "../src/jobs"
import { underFakeTime } from "./fake-time"

const PROJECT_ID = "video-checks"

afterEach(() => {
  jest.useRealTimers()
})

function videoModel(status: VideoModel["status"]): VideoModel {
  return {
    providerId: "test",
    modelId: "director",
    definition: { kind: "video", providerId: "test", modelId: "director" },
    start: async () => ({ operation: "job_1" }),
    status,
  }
}

function sixb(storage: InMemoryStorage, video: VideoModel) {
  return new SixbHost({
    id: PROJECT_ID,
    ontology: [],
    broker: new InMemoryBroker(),
    storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
    models: { video: [video] },
  })
}

describe("agent.model-call.check", () => {
  // Removal proof: drop the model-call check from agentJobHandlers; the job is never claimed, and
  // the generation stays pending.
  test("settles a generation nobody reads again, in a process that did not start it", async () => {
    let checks = 0
    const video = videoModel(async () =>
      checks++ === 0
        ? { status: "pending" }
        : {
            status: "completed",
            output: { videos: [{ data: new Uint8Array([0, 0, 0, 8]), mediaType: "video/mp4" }] },
          }
    )
    const storage = new InMemoryStorage()
    jest.useFakeTimers()
    const requester = bindRequestExecution(sixb(storage, video), {
      request: new Request("http://localhost/videos"),
      authorization: { type: "disabled" },
    })
    const { callId } = await requester.models.video.start({ prompt: "a fox", duration: 4 })

    // The process that started it is gone; only storage carries on.
    const host = sixb(storage, video)
    const worker = new JobWorker({
      projectId: PROJECT_ID,
      jobs: storage.jobs,
      kinds: agentJobHandlers(host),
    })
    await worker.start()
    try {
      const settled = await underFakeTime(
        async () => {
          const record = await storage.aiUsage.getModelCallOperation({
            projectId: PROJECT_ID,
            callId,
          })
          return record?.status === "completed" ? record : null
        },
        "scheduled video check",
        1_000
      )

      expect(settled.result).toMatchObject({ usage: { outputVideoMs: 4_000 } })
      expect(checks).toBe(2)
      expect(
        await storage.aiUsage.getModelCallFiles({ projectId: PROJECT_ID, callId })
      ).toMatchObject({ files: [{ mediaType: "video/mp4" }] })
    } finally {
      await worker.stop()
    }
  })

  // Removal proof: drop the MAX_VIDEO_CHECK_ATTEMPTS bound from the handler; a check that fails on
  // every look is asked for again forever.
  test("gives up on a check that keeps failing past its ceiling", async () => {
    const host = sixb(
      new InMemoryStorage(),
      videoModel(async () => ({ status: "pending" }))
    )
    const puts: PutJobInput[] = []
    const failing: Storage = new Proxy(host.storage, {
      get: (target, property, receiver) => {
        if (property === "aiUsage") {
          return override(target.aiUsage!, "getModelCallOperation", async () => {
            throw new Error("storage unavailable")
          })
        }
        if (property === "jobs") {
          return override(target.jobs, "put", async (input: PutJobInput) => {
            puts.push(input)
          })
        }
        return Reflect.get(target, property, receiver)
      },
    })
    const gaveUp = spyOn(console, "error").mockImplementation(() => {})
    const check = agentJobHandlers({ ...hostParts(host), storage: failing })[
      "agent.model-call.check"
    ]
    if (!check) throw new Error("[Test] Expected the model-call check's handler.")
    const job = (failures: number): ClaimedJob => ({
      projectId: PROJECT_ID,
      kind: "agent.model-call.check",
      key: "call_1",
      payload: { callId: "call_1", failures },
      attempt: 1,
      execution: { token: "exec_1", leaseExpiresAt: new Date() },
    })

    try {
      await check.run(job(MAX_VIDEO_CHECK_ATTEMPTS - 2), new AbortController().signal)
      expect(puts.map((input) => input.payload)).toEqual([
        { callId: "call_1", failures: MAX_VIDEO_CHECK_ATTEMPTS - 1 },
      ])
      expect(gaveUp).not.toHaveBeenCalled()

      await check.run(job(MAX_VIDEO_CHECK_ATTEMPTS - 1), new AbortController().signal)
      expect(puts).toHaveLength(1)
      expect(gaveUp).toHaveBeenCalledTimes(1)
    } finally {
      gaveUp.mockRestore()
    }
  })
})

function hostParts(host: SixbHost): Omit<AgentJobHost, "storage"> {
  const { id, queues, definitions, blobStorage } = host
  return { id, queues, definitions, blobStorage }
}

/** The object, with one method answered otherwise. */
function override<T extends object>(target: T, method: keyof T, answer: unknown): T {
  return new Proxy(target, {
    get: (object, property, receiver) =>
      property === method ? answer : Reflect.get(object, property, receiver),
  })
}
