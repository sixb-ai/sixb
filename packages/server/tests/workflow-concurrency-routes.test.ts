import { describe, expect, test } from "bun:test"
import {
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  SixbHost,
} from "@sixb/core"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

const classify = defineWorkflowStep("classify")
  .input({ threadId: "string" })
  .output({})
  .run(() => ({}))

const classifyThread = defineWorkflow("classify-thread")
  .input({ threadId: "string" })
  .concurrency({ key: ({ input }) => input.threadId, limit: 1, join: true })
  .then(classify)

function createApp() {
  const host = new SixbHost({
    id: "inbox",
    ontology: [],
    workflows: [classifyThread],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
  })

  return createSixbApi(new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() }))
}

async function requestRun(app: ReturnType<typeof createApp>, runId: string) {
  const response = await app.fetch(
    new Request("http://localhost/api/workflows/classify-thread/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: { threadId: "thread-1" }, runId }),
    })
  )
  expect(response.status).toBe(202)

  return (await response.json()) as { runId: string; created: boolean }
}

describe("workflow run request route", () => {
  // Removal proof: drop `created` from `RequestWorkflowRunResponseSchema` (schemas/workflows.ts)
  // and the response no longer says which request joined.
  test("says whether the request queued its run or joined one", async () => {
    const app = createApp()

    const first = await requestRun(app, "run-first")
    expect(first).toMatchObject({ runId: "run-first", created: true })

    // The second change of the thread joins the run that has not started: its id names no run.
    const second = await requestRun(app, "run-second")
    expect(second).toMatchObject({ runId: "run-first", created: false })
  })
})
