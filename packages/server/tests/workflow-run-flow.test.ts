import { afterEach, describe, expect, test } from "bun:test"
import {
  type AuthorizationContext,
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
import { emptyGrantIndex } from "@sixb/core/internal/authorization"
import { createTestSixb } from "@sixb/core/testing"
import { WorkflowWorker } from "../../workflow-worker/src"
import { createSixbApi, SixbServer } from "../src/server"
import { createTestBrowserPolicy } from "./helpers"

// The Console draws a run from the flow it ran: the shape it recorded, which a deploy may change
// or remove. A mailroom's classifier fails; then a deploy adds a step; then one removes the
// workflow while its failed run is still read.

const workers: WorkflowWorker[] = []

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.stop()
})

const load = defineWorkflowStep("load")
  .input({ thread: "string" })
  .output({ subject: "string" })
  .run(({ input }) => ({ subject: `Invoice ${input.thread}` }))

const classify = defineWorkflowStep("classify", { retry: { attempts: 2, backoffMs: 1 } })
  .input({ subject: "string" })
  .output({ kind: "string" })
  .run(() => {
    throw new Error("The classifier answered 503.")
  })

const report = defineWorkflowStep("report")
  .input({ kind: "string" })
  .output({ line: "string" })
  .run(({ input }) => ({ line: input.kind }))

const v1 = defineWorkflow("classify-email")
  .input({ thread: "string" })
  .concurrency({ key: ({ input }) => input.thread, limit: 1 })
  .then(load)
  .then(classify)

// The deploy adds a step after the ones the run reached: its shape changed, and still fits.
const v2 = defineWorkflow("classify-email")
  .input({ thread: "string" })
  .concurrency({ key: ({ input }) => input.thread, limit: 1 })
  .then(load)
  .then(classify)
  .then(report)

const unrelated = defineWorkflow("archive")
  .input({})
  .then(report, () => ({ kind: "archived" }))

// An import that waits six hours between its batches: a deploy removes it meanwhile.
const legacyImport = defineWorkflow("legacy-import")
  .input({ batch: "string" })
  .sleep(6 * 60 * 60_000)
  .then(load, ({ input }) => ({ thread: input.batch }))

/** A process of one deployment: the same storage, the code of one version. */
function process(storage: InMemoryStorage, workflows: readonly WorkflowDefinition[]) {
  const host = new SixbHost({
    id: "mailroom",
    ontology: [],
    storage,
    queues: new InMemoryQueues(),
    broker: new InMemoryBroker(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    workflows,
    onError() {},
  })
  const app = createSixbApi(
    new SixbServer({ host, quiet: true, browser: createTestBrowserPolicy() })
  )
  const get = async (path: string) => {
    const response = await app.handle(new Request(`http://localhost/api/${path}`))
    return { status: response.status, body: await response.json() }
  }

  return { host, get }
}

/** Resolves once the log holds an event of `type` for this run, one already there included. */
async function announced(
  host: SixbHost,
  type: "workflow.run.finished" | "workflow.run.waiting",
  runId: string
): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const stop = await host.events.subscribe({ from: "earliest", types: [type] }, (events) => {
    if (events.some((event) => (event.payload as { runId?: string }).runId === runId)) resolve()
  })

  try {
    await promise
  } finally {
    stop()
  }
}

async function failedRun(storage: InMemoryStorage) {
  const deployed = process(storage, [v1])
  const worker = new WorkflowWorker(deployed.host)
  workers.push(worker)
  await worker.start()

  await createTestSixb(deployed.host).workflows.request(v1, {
    input: { thread: "t-417" },
    runId: "run-1",
  })
  await announced(deployed.host, "workflow.run.finished", "run-1")

  await worker.stop()
  return deployed
}

describe("a run's flow in the Console", () => {
  test("is the workflow's own until a deploy changes it, then the version the run ran", async () => {
    const storage = new InMemoryStorage()
    const first = await failedRun(storage)

    const workflow = await first.get("workflows/classify-email")
    expect(workflow.body.flow).toMatchObject({
      concurrency: { limit: 1, join: false, keyed: true },
      nodes: [
        { type: "step", key: "load", attempts: 3 },
        { type: "step", key: "classify", attempts: 2 },
      ],
    })

    const before = await first.get("workflow-runs/run-1")
    expect(before.body.flow).toMatchObject({ changed: false, removed: false })
    expect(before.body.run.retry).toMatchObject({ retryable: true, nodeIndex: 1 })

    const deployed = process(storage, [v2])
    const after = await deployed.get("workflow-runs/run-1")
    expect(after.body.flow).toMatchObject({ changed: true, removed: false })
    expect(after.body.flow.nodes.map((node: { key: string }) => node.key)).toEqual([
      "load",
      "classify",
    ])
  })

  // Removal proof: take the `removedWorkflows` branch out of the runs facade's `list`; the runs of
  // deployed workflows come back instead, and the left-behind import is not among them.
  test("still in progress after their workflow was removed are listed to who may run them", async () => {
    const storage = new InMemoryStorage()
    const deployed = process(storage, [legacyImport])
    const worker = new WorkflowWorker(deployed.host)
    workers.push(worker)
    await worker.start()
    await createTestSixb(deployed.host).workflows.request(legacyImport, {
      input: { batch: "2026-11" },
      runId: "import-7",
    })
    await announced(deployed.host, "workflow.run.waiting", "import-7")
    await worker.stop()

    const removed = process(storage, [unrelated])
    const listed = await removed.get("workflow-runs?removedWorkflows=true")
    expect(listed.body.runs.map((run: { id: string }) => run.id)).toEqual(["import-7"])

    const allowed = (workflowIds: readonly string[]): AuthorizationContext => ({
      principal: { type: "user", id: "usr_operator" },
      groupIds: [],
      roleIds: [],
      grants: { ...emptyGrantIndex(), "run:workflow": new Set(workflowIds) },
    })
    const operator = createTestSixb(removed.host, { authorization: allowed(["legacy-import"]) })
    const stranger = createTestSixb(removed.host, { authorization: allowed(["archive"]) })

    const mine = await operator.workflows.runs.list({ removedWorkflows: true })
    expect(mine.runs.map((run) => run.id)).toEqual(["import-7"])
    const theirs = await stranger.workflows.runs.list({ removedWorkflows: true })
    expect(theirs.runs).toEqual([])
  })

  // Removal proof: put `source.getById(workflowId) !== null` back into `canAccessHistory`
  // (workflows/execution.ts): the principal reads no run of the removed workflow.
  test("of a removed workflow is still read, from the shape it recorded", async () => {
    const storage = new InMemoryStorage()
    await failedRun(storage)

    const removed = process(storage, [unrelated])
    const detail = await removed.get("workflow-runs/run-1")
    expect(detail.status).toBe(200)
    expect(detail.body.flow).toMatchObject({ removed: true, changed: false })
    expect(detail.body.flow.nodes).toHaveLength(2)
    expect(detail.body.run.retry).toMatchObject({
      retryable: false,
      reason: "workflow_removed",
    })

    const authorization: AuthorizationContext = {
      principal: { type: "user", id: "usr_operator" },
      groupIds: [],
      roleIds: [],
      grants: { ...emptyGrantIndex(), "run:workflow": new Set(["classify-email"]) },
    }
    const operator = createTestSixb(removed.host, { authorization })
    await expect(operator.workflows.runs.getById("run-1")).resolves.toMatchObject({
      id: "run-1",
      status: "failed",
    })
    await expect(operator.workflows.runs.listNodes("run-1")).resolves.toMatchObject({ total: 2 })
  })
})
