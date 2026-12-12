import { describe, expect, test } from "bun:test"
import {
  defineAction,
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  param,
  ref,
  SixbHost,
  type WorkflowDefinition,
  WorkflowRunRetryError,
} from "@sixb/core"
import { claimTestWorkflowRun, createTestSixb } from "@sixb/core/testing"
import {
  announced,
  children,
  classifyThread,
  createHost,
  EmailThread,
  ended,
  failing,
  gates,
  opens,
  report,
  runs,
  start,
  threads,
  useChildrenFixture,
} from "./children-fixture"

// A mailroom classifies email threads with a provider that is down for a while. Once it is back,
// or a deploy fixed the step, someone retries the runs that failed.

useChildrenFixture()

/** The provider fails while it is down, and then for `failuresLeft` more calls. */
const outage = { down: true, failuresLeft: 0, calls: 0 }

function resetOutage(): void {
  outage.down = true
  outage.failuresLeft = 0
  outage.calls = 0
}

const loads: string[] = []

const loadThread = defineWorkflowStep("load-thread")
  .input({ thread: ref(EmailThread) })
  .output({ subject: "string" })
  .run(({ input }) => {
    loads.push(input.thread.primaryId)
    return { subject: `Invoice ${input.thread.primaryId}` }
  })

const classify = defineWorkflowStep("classify", { retry: { attempts: 2, backoffMs: 1 } })
  .input({ subject: "string" })
  .output({ kind: "string" })
  .run(({ attemptKey }) => {
    outage.calls += 1
    if (outage.down) throw new Error(`The classifier answered 503 (${attemptKey}).`)
    if (outage.failuresLeft > 0) {
      outage.failuresLeft -= 1
      throw new Error(`The classifier answered 503 (${attemptKey}).`)
    }
    return { kind: "invoice" }
  })

const classifyEmail = defineWorkflow("classify-email")
  .input({ thread: ref(EmailThread) })
  .then(loadThread)
  .then(classify)

function host(workflows: readonly WorkflowDefinition[], actions = [fileInvoice]) {
  return new SixbHost({
    id: "workflow-retries",
    ontology: [EmailThread],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    actions,
    workflows,
  })
}

const filed: string[] = []
const fileInvoice = defineAction("file-invoice")
  .params({ subject: param("string") })
  .writeback(({ params }) => {
    if (outage.down) throw new Error("The ledger is read-only for maintenance.")
    filed.push(params.subject)
  })

const thread = { objectTypeId: "EmailThread", primaryId: "thread-417" }

async function failedRun(sixbHost: SixbHost, workflow: WorkflowDefinition, input: object) {
  await createTestSixb(sixbHost).workflows.requestById({
    workflowId: workflow.id,
    runId: "run-1",
    input: { ...input },
  })
  await start(sixbHost)

  const failed = await ended(sixbHost, "run-1")
  expect(failed.status).toBe("failed")
  return failed
}

async function retried(sixbHost: SixbHost, id = "run-1") {
  const retry = await createTestSixb(sixbHost).workflows.runs.retry(id)

  // Its second end: the first was the failure it was retried from.
  return { retry, run: await ended(sixbHost, id, 2) }
}

describe("retrying a failed run", () => {
  test("a step that failed after its attempts restarts there, and nothing before it runs again", async () => {
    resetOutage()
    loads.length = 0
    const sixbHost = host([classifyEmail])
    const failed = await failedRun(sixbHost, classifyEmail, { thread })
    expect(outage.calls).toBe(2)

    outage.down = false
    const { retry, run } = await retried(sixbHost)

    expect(retry).toMatchObject({ nodeIndex: 1, run: { id: "run-1", status: "queued" } })
    expect(run).toMatchObject({ status: "succeeded", executionId: failed.executionId })
    expect(loads).toEqual(["thread-417"])

    const { nodes } = await runs(sixbHost).nodes.list({
      projectId: sixbHost.id,
      workflowRunId: "run-1",
      order: "asc",
    })
    expect(nodes.map((node) => [node.nodeId, node.status, node.attempt])).toEqual([
      ["load-thread", "succeeded", 1],
      ["classify", "succeeded", 3],
    ])
    expect(nodes[1]?.restartAttempt).toBe(3)
    expect(nodes[1]?.earlierErrors).toHaveLength(2)

    // The step's own words, in a line, beside the public message: why it failed, for the page.
    // Removal proof: drop `reason` from `workflowNodeFailure` in node-failure.ts.
    expect(nodes[1]?.earlierErrors?.[0]).toMatchObject({
      message: "Workflow node execution failed.",
      details: { reason: "The classifier answered 503 (run-1:classify:attempt:1)." },
    })
  })

  // Removal proof: count attempts from 1 in the step executor again; the retried step fails on
  // its first new attempt, as attempt 3 of 2.
  test("the restarted step gets all its attempts again", async () => {
    resetOutage()
    const sixbHost = host([classifyEmail])
    await failedRun(sixbHost, classifyEmail, { thread })

    // Back, but for one more failure: the restarted step's first attempt fails, its second works.
    outage.down = false
    outage.failuresLeft = 1
    const { run } = await retried(sixbHost)

    expect(run.status).toBe("succeeded")
    expect(outage.calls).toBe(4)
    const node = await runs(sixbHost).nodes.getById({
      projectId: sixbHost.id,
      id: "run-1:node:1",
    })
    expect(node).toMatchObject({ status: "succeeded", attempt: 4, restartAttempt: 3 })
  })

  test("an action node asks for its action afresh", async () => {
    resetOutage()
    filed.length = 0
    const fileEmail = defineWorkflow("file-email")
      .input({ thread: ref(EmailThread) })
      .then(loadThread)
      .then(fileInvoice, ({ steps }) => ({ params: { subject: steps.loadThread.subject } }))
    const sixbHost = host([fileEmail])
    await failedRun(sixbHost, fileEmail, { thread })

    outage.down = false
    const { run } = await retried(sixbHost)

    expect(run.status).toBe("succeeded")
    expect(filed).toEqual(["Invoice thread-417"])

    const actionRuns = sixbHost.storage.actionRuns
    const first = await actionRuns?.getById({ projectId: sixbHost.id, id: "run-1:action:1" })
    const again = await actionRuns?.getById({
      projectId: sixbHost.id,
      id: "run-1:action:1:attempt:2",
    })
    expect(first?.status).toBe("failed")
    expect(again?.status).toBe("succeeded")
  })

  test("a run that failed before its node started restarts at that node", async () => {
    resetOutage()
    const mapped = defineWorkflow("classify-mapped")
      .input({ thread: ref(EmailThread) })
      .then(loadThread)
      .then(classify, ({ steps }) => {
        if (outage.down) throw new Error("The subject is not readable yet.")
        return { subject: steps.loadThread.subject }
      })
    const sixbHost = host([mapped])
    await failedRun(sixbHost, mapped, { thread })

    const nodes = await runs(sixbHost).nodes.list({
      projectId: sixbHost.id,
      workflowRunId: "run-1",
    })
    expect(nodes.total).toBe(1)

    outage.down = false
    const { retry, run } = await retried(sixbHost)
    expect(retry?.nodeIndex).toBe(1)
    expect(run.status).toBe("succeeded")
    expect(outage.calls).toBe(1)
  })

  // A parked attempt reads its input back from the node; a retried run must not, or a deploy that
  // fixed the mapper changes nothing. Removal proof: drop the `nodeRun.status !== "running"` check
  // of the step executor's `restore`, and the restarted step gets the subject it failed on.
  test("a restarted step gets its input from its mapper again", async () => {
    resetOutage()
    let mapping = 0
    const stamped = defineWorkflow("classify-stamped")
      .input({ thread: ref(EmailThread) })
      .then(loadThread)
      .then(classify, ({ steps }) => {
        mapping += 1
        return { subject: `${steps.loadThread.subject} (mapping ${mapping})` }
      })
    const sixbHost = host([stamped])
    await failedRun(sixbHost, stamped, { thread })

    outage.down = false
    const { run } = await retried(sixbHost)

    expect(run.status).toBe("succeeded")
    expect(mapping).toBe(2)
    const node = await runs(sixbHost).nodes.getById({
      projectId: sixbHost.id,
      id: "run-1:node:1",
    })
    expect(node?.input).toEqual({ subject: "Invoice thread-417 (mapping 2)" })
  })

  // Removal proof: drop the `restartRequestedAt` conditions in `analyzeRunningWorkflowHistory` and in
  // the in-memory store's `restart`; the node a dead execution failed restarts as if retried, and
  // the run succeeds.
  test("a node a dead execution failed, its run left running, ends the run as before", async () => {
    resetOutage()
    outage.down = false
    loads.length = 0
    const sixbHost = host([classifyEmail])
    await createTestSixb(sixbHost).workflows.requestById({
      workflowId: classifyEmail.id,
      runId: "run-1",
      input: { thread },
    })

    // An execution took the run, failed its first node, and died before failing the run.
    const storage = runs(sixbHost)
    const projectId = sixbHost.id
    const { execution: dead } = await claimTestWorkflowRun(storage, { projectId, id: "run-1" })
    await storage.nodes.start({
      projectId,
      id: "run-1:node:0",
      workflowRunId: "run-1",
      workflowId: classifyEmail.id,
      nodeIndex: 0,
      nodeType: "step",
      nodeId: "load-thread",
      nodeKey: "loadThread",
      input: { thread },
      executionToken: dead.token,
    })
    await storage.nodes.finish({
      projectId,
      id: "run-1:node:0",
      status: "failed",
      error: {
        code: "workflow.node_failed",
        message: "Workflow node execution failed.",
        retryable: false,
        at: new Date().toISOString(),
      },
      executionToken: dead.token,
    })

    await storage.handBack({
      projectId,
      id: "run-1",
      executionToken: dead.token,
      spentAttempt: true,
    })

    await start(sixbHost)
    const run = await ended(sixbHost, "run-1")

    expect(run.status).toBe("failed")
    expect(loads).toEqual([])
    await expect(storage.nodes.getById({ projectId, id: "run-1:node:0" })).resolves.toMatchObject({
      status: "failed",
      attempt: 1,
    })
  })

  // Removal proof: drop the `.catch` turning the store's refusal into `refusalSince` in
  // `retryWorkflowRun`; the second retry fails with a bare `WorkflowRunError`, a 400 without reason.
  test("of two retries asked at once, one restarts the run and the other says why it can't", async () => {
    resetOutage()
    const sixbHost = host([classifyEmail])
    await failedRun(sixbHost, classifyEmail, { thread })

    outage.down = false
    const sixb = createTestSixb(sixbHost)
    const outcomes = await Promise.allSettled([
      sixb.workflows.runs.retry("run-1"),
      sixb.workflows.runs.retry("run-1"),
    ])

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["fulfilled", "rejected"])
    const refused = outcomes.find((outcome) => outcome.status === "rejected")
    expect(refused?.status === "rejected" ? refused.reason : null).toBeInstanceOf(
      WorkflowRunRetryError
    )
    expect(refused?.status === "rejected" ? refused.reason : null).toMatchObject({
      reason: "not_failed",
    })
    expect((await ended(sixbHost, "run-1", 2)).status).toBe("succeeded")
  })

  test("a run that has not failed is refused, with the reason", async () => {
    resetOutage()
    outage.down = false
    const sixbHost = host([classifyEmail])
    await createTestSixb(sixbHost).workflows.requestById({
      workflowId: classifyEmail.id,
      runId: "run-1",
      input: { thread },
    })
    await start(sixbHost)
    await ended(sixbHost, "run-1")

    const refused = await createTestSixb(sixbHost)
      .workflows.runs.retry("run-1")
      .catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(WorkflowRunRetryError)
    expect(refused).toMatchObject({ reason: "not_failed" })
  })
})

describe("retrying a run that runs others", () => {
  const listThreads = defineWorkflowStep("list-threads")
    .input({ count: "integer" })
    .output({ ids: { type: "array", items: "string" } })
    .run(({ input }) => ({ ids: Array.from({ length: input.count }, (_, index) => `t${index}`) }))

  const classifyHistory = defineWorkflow("classify-history")
    .input({ count: "integer" })
    .then(listThreads)
    .forEach(classifyThread, ({ steps }) => threads(steps.listThreads.ids), { concurrency: 10 })
    .then(report)

  // Removal proof: skip `childrenToReplace` in `runChildren`; the restarted node finds its failed
  // children again, and this test and the next one time out.
  test("a .forEach() keeps the children that succeeded and starts the failed items again", async () => {
    for (const id of ["t3", "t50", "t99"]) failing.add(id)
    const sixbHost = createHost([classifyHistory, classifyThread])
    await createTestSixb(sixbHost).workflows.requestById({
      workflowId: classifyHistory.id,
      runId: "history",
      input: { count: 100 },
    })
    await start(sixbHost)
    // No fail-fast: the node fails once all 100 children have ended.
    expect((await ended(sixbHost, "history")).status).toBe("failed")

    // Each child's end names its parent, whose page counts it live. Removal proof: drop
    // `parentRunId` from `onRunFinished` in events.ts; this waits for good.
    await announced(
      sixbHost,
      "workflow.run.finished",
      (event) => event.payload.parentRunId === "history",
      100
    )

    failing.clear()
    await createTestSixb(sixbHost).workflows.runs.retry("history")

    const run = await ended(sixbHost, "history", 2)
    expect(run.output).toEqual({ line: "100 classified, 0 failed" })

    const all = await children(sixbHost, "history")
    expect(all).toHaveLength(103)

    const current = await runs(sixbHost).list({
      projectId: sixbHost.id,
      parentNodeRunId: "history:node:1",
      limit: 1_000,
    })
    expect(current.total).toBe(100)
    const restarted = current.runs.filter((child) => child.id.includes(":attempt:2:"))
    expect(restarted.map((child) => child.id).sort()).toEqual([
      "history:workflow:1:attempt:2:3",
      "history:workflow:1:attempt:2:50",
      "history:workflow:1:attempt:2:99",
    ])
    expect(restarted.every((child) => child.status === "succeeded")).toBe(true)
  })

  // Removal proof: drop `parentRunId` from the `workflow.run.retried` event in run-retry.ts; the
  // parent's page no longer hears its child go back to the queue.
  test("a child retried alone names the run that waits on it", async () => {
    failing.add("t0")
    const held = Promise.withResolvers<void>()
    gates.set("t1", held.promise)
    opens.push(() => held.resolve())

    const sixbHost = createHost([classifyHistory, classifyThread])
    await createTestSixb(sixbHost).workflows.requestById({
      workflowId: classifyHistory.id,
      runId: "history",
      input: { count: 2 },
    })
    await start(sixbHost)
    expect((await ended(sixbHost, "history:workflow:1:0")).status).toBe("failed")

    // Its parent still waits on the other child.
    failing.clear()
    await createTestSixb(sixbHost).workflows.runs.retry("history:workflow:1:0")

    const events = await sixbHost.events.read({ topics: ["workflows"] })
    expect(events.find((event) => event.type === "workflow.run.retried")?.payload).toMatchObject({
      runId: "history:workflow:1:0",
      parentRunId: "history",
    })

    held.resolve()
    expect((await ended(sixbHost, "history")).status).toBe("succeeded")
  })

  test("a .then(childWorkflow) starts a new run of its child", async () => {
    failing.add("thread-417")
    const classifyOne = defineWorkflow("classify-one")
      .input({ thread: ref(EmailThread) })
      .then(classifyThread)
    const sixbHost = createHost([classifyOne, classifyThread])
    await createTestSixb(sixbHost).workflows.requestById({
      workflowId: classifyOne.id,
      runId: "one",
      input: { thread },
    })
    await start(sixbHost)
    expect((await ended(sixbHost, "one")).status).toBe("failed")

    failing.clear()
    await createTestSixb(sixbHost).workflows.runs.retry("one")
    expect((await ended(sixbHost, "one", 2)).status).toBe("succeeded")

    const first = await runs(sixbHost).getById({ projectId: sixbHost.id, id: "one:workflow:0" })
    const again = await runs(sixbHost).getById({
      projectId: sixbHost.id,
      id: "one:workflow:0:attempt:2",
    })
    expect(first).toMatchObject({ status: "failed", parentRunId: "one" })
    expect(first?.parentNodeRunId).toBeUndefined()
    expect(again).toMatchObject({ status: "succeeded", parentNodeRunId: "one:node:0" })
  })
})
