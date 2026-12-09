import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { InMemoryStorage } from "@sixb/core"
import { ranOnNewerRelease } from "@sixb/core/internal/workflows"
import type { WorkflowRunStorage, WorkflowShape } from "@sixb/core/storage"

// Which release a run belongs to while a deploy rolls out: the newer one, while its workers start.

const projectId = "rolling-deploy"
const MINUTE = 60_000
const monday = new Date("2026-06-01T09:00:00.000Z")
const tuesday = new Date("2026-06-02T10:00:00.000Z")

const shape = (id: string): WorkflowShape => ({ id, input: {}, triggers: [], nodes: [] })

afterEach(() => {
  setSystemTime()
})

async function deploy(storage: WorkflowRunStorage, hash: string, at: Date) {
  await storage.definitions.register({
    projectId,
    definitions: [{ workflowId: "classify-thread", hash, shape: shape(hash) }],
    registeredAt: at,
  })
}

describe("a rolling deploy", () => {
  // Reproduce: measure the window from `registeredAt` again in `ranOnNewerRelease`; release B,
  // first seen on Tuesday morning, looks four hours old, and A fails its runs.
  test("leaves to a release deployed again after a rollback the runs it ran", async () => {
    const storage = new InMemoryStorage().workflowRuns

    await deploy(storage, "a", monday)
    await deploy(storage, "b", tuesday)
    // Rolled back to A ten minutes later, then B rolls out again in the afternoon.
    await deploy(storage, "a", new Date(tuesday.getTime() + 10 * MINUTE))
    const afternoon = new Date(tuesday.getTime() + 250 * MINUTE)
    await deploy(storage, "b", afternoon)

    // An A worker restarts meanwhile: A is still the older release.
    await deploy(storage, "a", new Date(afternoon.getTime() + 2 * MINUTE))

    setSystemTime(new Date(afternoon.getTime() + 5 * MINUTE))
    // A run release B started.
    const run = { definitionHash: "b" }

    await expect(
      ranOnNewerRelease({ workflowRuns: storage, projectId, run, definitionHash: "a" })
    ).resolves.toBe(true)

    // Past the window, A's code is a rollback again: the change stands.
    setSystemTime(new Date(afternoon.getTime() + 31 * MINUTE))
    await expect(
      ranOnNewerRelease({ workflowRuns: storage, projectId, run, definitionHash: "a" })
    ).resolves.toBe(false)
  })
})
