import { afterEach, describe, expect, test } from "bun:test"
import {
  defineIntervention,
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  SixbHost,
  type WorkflowDefinition,
} from "@sixb/core"
import { hashWorkflowShape, workflowShape } from "@sixb/core/internal/workflows"
import { createTestSixb } from "@sixb/core/testing"
import { WorkflowWorker } from "../../workflow-worker/src"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

// A deploy reshapes a workflow while one of its runs waits for a review, and the reviewer answers
// through the API of another release. Each release is a host of its own over the storage and
// queues they share, as two deployments of one project share one database.
//
// To see what the guard proves, restore the 400 `requireRegisteredInterventionNode` answered in the
// submit route: "a step inserted before the review" gets it, and its run stays waiting forever.

const prepareQuote = defineWorkflowStep("prepare-quote")
  .input({ threadId: "string" })
  .output({ threadId: "string", amountCents: "integer" })
  .run(({ input }) => ({ threadId: input.threadId, amountCents: 12_500 }))

const checkPrice = defineWorkflowStep("check-price")
  .input({ threadId: "string", amountCents: "integer" })
  .output({ threadId: "string", amountCents: "integer" })
  .run(({ input }) => input)

const reviewQuote = defineIntervention("review-quote")
  .input({ threadId: "string", amountCents: "integer" })
  .response({ accepted: "boolean" })

/** The quote as it was: prepared, then reviewed by a person. */
const v1 = defineWorkflow("handle-quote")
  .input({ threadId: "string" })
  .then(prepareQuote)
  .then(reviewQuote)

/** The next release checks the price before the review. */
const v2 = defineWorkflow("handle-quote")
  .input({ threadId: "string" })
  .then(prepareQuote)
  .then(checkPrice)
  .then(reviewQuote)

interface Shared {
  readonly storage: InMemoryStorage
  readonly queues: InMemoryQueues
}

const workers: WorkflowWorker[] = []

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.stop()
})

function release(workflow: WorkflowDefinition, shared: Shared) {
  const host = new SixbHost({
    id: "quotes",
    ontology: [],
    workflows: [workflow],
    storage: shared.storage,
    queues: shared.queues,
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    onError() {},
  })
  const api = createSixbApi(
    new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
  )

  return {
    host,
    async startWorker() {
      const worker = new WorkflowWorker(host)
      workers.push(worker)
      await worker.start()
      return worker
    },
    /** Answers or cancels the run's review, the node at `nodeIndex`. */
    review(runId: string, action: "submit" | "cancel", nodeIndex = 1) {
      const body = action === "submit" ? { response: { accepted: true } } : {}
      return api.handle(
        new Request(
          `http://api.localhost/api/workflow-interventions/${runId}:intervention:${nodeIndex}/${action}`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        )
      )
    },
  }
}

function shared(): Shared {
  return { storage: new InMemoryStorage(), queues: new InMemoryQueues() }
}

async function waitForRun(host: SixbHost, runId: string, status: string) {
  for (let turn = 0; turn < 5_000; turn++) {
    const run = await host.storage.workflowRuns!.getById({ projectId: host.id, id: runId })
    if (run?.status === status) return run

    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  throw new Error(`[Test] Run '${runId}' never became ${status}.`)
}

/** Requests a quote on `on` and runs it, on that release's worker, until it waits for its review. */
async function waitingForReview(on: ReturnType<typeof release>, runId: string) {
  const worker = await on.startWorker()
  await createTestSixb(on.host).workflows.requestById({
    workflowId: "handle-quote",
    runId,
    input: { threadId: "thread-1" },
  })

  await waitForRun(on.host, runId, "waiting")
  await worker.stop()
}

async function nodeStatuses(host: SixbHost, runId: string): Promise<string[]> {
  const { nodes } = await host.storage.workflowRuns!.nodes.list({
    projectId: host.id,
    workflowRunId: runId,
    order: "asc",
  })

  return nodes.map((node) => `${node.nodeId}:${node.status}`)
}

async function reviewStatus(host: SixbHost, runId: string, nodeIndex = 1) {
  const review = await host.storage.workflowInterventions!.getById({
    projectId: host.id,
    id: `${runId}:intervention:${nodeIndex}`,
  })

  return review?.status
}

describe("a review answered after a deploy", () => {
  test("a step inserted before the review ends the run failed, and the answer says why", async () => {
    const services = shared()
    const before = release(v1, services)
    const after = release(v2, services)
    await waitingForReview(before, "quote-1")

    const response = await after.review("quote-1", "submit")

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      code: "workflow.definition_changed",
      error:
        "[SixbServer] Workflow 'handle-quote' changed since this review opened: Node 2, intervention 'review-quote', is now step 'check-price'. Workflow run 'quote-1' ended failed; request the workflow again to start over on the new version.",
    })

    // The run ends as its resume would have ended it, instead of waiting on an answer it can't take.
    const run = await waitForRun(after.host, "quote-1", "failed")
    expect(run.wait).toBeUndefined()
    expect(run.error).toMatchObject({
      code: "workflow.definition_changed",
      message:
        "The workflow changed in a way this run can't resume on. Node 2, intervention 'review-quote', is now step 'check-price'.",
      details: { nodeId: "review-quote", nodeIndex: 1, nodeRunId: "quote-1:node:1" },
    })
    expect(await nodeStatuses(after.host, "quote-1")).toEqual([
      "prepare-quote:succeeded",
      "review-quote:failed",
    ])
    expect(await reviewStatus(after.host, "quote-1")).toBe("cancelled")

    const finished = await after.host.events.read({ types: ["workflow.run.finished"] })
    expect(finished.map((event) => event.payload)).toMatchObject([
      { runId: "quote-1", status: "failed", error: { code: "workflow.definition_changed" } },
    ])
  })

  test("an older release leaves a run a newer one ran to it, and the answer can be given again", async () => {
    const services = shared()
    const older = release(v1, services)
    const newer = release(v2, services)

    // The older release rolled out first; the newer one is rolling out now and ran the quote.
    await services.storage.workflowRuns.definitions.register({
      projectId: "quotes",
      definitions: [
        { workflowId: v1.id, hash: hashWorkflowShape(workflowShape(v1)), shape: workflowShape(v1) },
      ],
      registeredAt: new Date(Date.now() - 60_000),
    })
    await waitingForReview(newer, "quote-2")

    // Guard proof: drop the `ranOnNewerRelease` refusal from the submit route; the older release
    // fails the run the newer one is running.
    const refused = await older.review("quote-2", "submit", 2)

    expect(refused.status).toBe(503)
    expect(refused.headers.get("retry-after")).toBe("60")
    expect(await refused.json()).toEqual({
      error:
        "[SixbServer] Workflow run 'quote-2' last ran on a newer version of workflow 'handle-quote' than this server's, which is still rolling out. Answer the review again once the deploy is done.",
    })
    expect(await waitForRun(older.host, "quote-2", "waiting")).toMatchObject({ status: "waiting" })
    expect(await reviewStatus(older.host, "quote-2", 2)).toBe("pending")

    // The same answer, through the newer release, resumes the run.
    await newer.startWorker()
    expect((await newer.review("quote-2", "submit", 2)).status).toBe(202)
    await waitForRun(newer.host, "quote-2", "succeeded")
  })

  test("a review whose run a deploy moved still cancels", async () => {
    const services = shared()
    const before = release(v1, services)
    const after = release(v2, services)
    await waitingForReview(before, "quote-3")

    // Guard proof: check the review's node in the cancel route, as the submit route does; the cancel
    // is refused.
    const response = await after.review("quote-3", "cancel")

    expect(response.status).toBe(200)
    expect(await waitForRun(after.host, "quote-3", "cancelled")).toMatchObject({
      error: { code: "runtime.cancelled" },
    })
    expect(await reviewStatus(after.host, "quote-3")).toBe("cancelled")
  })
})
