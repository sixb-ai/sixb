import { afterEach, describe, expect, jest, test } from "bun:test"
import {
  defineAgentStep,
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  prop,
  ref,
  SixbHost,
  stringEnum,
  type WorkflowDefinition,
} from "@sixb/core"
import { republishLostRuns } from "@sixb/core/internal/workers"
import {
  enqueueWorkflowResume,
  hashWorkflowShape,
  workflowShape,
} from "@sixb/core/internal/workflows"
import type { LanguageModel } from "@sixb/core/models"
import type { Queue, WorkflowQueueJob } from "@sixb/core/queues"
import { createTestSixb } from "@sixb/core/testing"
import { WorkflowWorker } from "../src"
import { ROLLING_DEPLOY_WINDOW_MS } from "../src/execution/definition-check"

// A deploy between two deliveries of one run: the run was started by one release's worker and is
// resumed by the next one's, on whatever that release defines. Each "release" here is a host of
// its own over the same storage and queues, as two deployments share one database.

afterEach(() => {
  jest.useRealTimers()
})

const shapeHash = (workflow: WorkflowDefinition) => hashWorkflowShape(workflowShape(workflow))
const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const thread = { objectTypeId: "EmailThread", primaryId: "thread-1" }

const DAY_MS = 24 * 60 * 60_000

type QueueRetryInput = Parameters<Queue<WorkflowQueueJob>["retry"]>[0]

function classify(kinds: [string, ...string[]], kind = kinds[0]) {
  return defineWorkflowStep("classify")
    .input({ thread: ref(EmailThread) })
    .output({ kind: stringEnum(kinds) })
    .run(() => ({ kind }))
}

/** Checked when a worker starts, never called: the tests end the agent's step themselves. */
const confirmModel: LanguageModel = {
  providerId: "test",
  modelId: "test-model",
  definition: { kind: "language", providerId: "test", modelId: "test-model", capabilities: {} },
  async stream() {
    throw new Error("[Test] The agent step's model must not be called.")
  },
}

const confirm = defineAgentStep("confirm-classification", {
  model: confirmModel,
  instructions: "Confirm the classification.",
})
  .input({ kind: "string" })
  .output({ confirmed: "boolean" })
  .prompt(({ input }) => `Confirm that the thread is of kind '${input.kind}'.`)

const record = defineWorkflowStep("record")
  .input({ confirmed: "boolean" })
  .output({ recorded: "boolean" })
  .run(({ input }) => ({ recorded: input.confirmed }))

const checkSender = defineWorkflowStep("check-sender")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread) })
  .run(({ input }) => ({ thread: input.thread }))

/** The workflow as it was when the run started: classify, then wait for an agent to confirm. */
function classifyThreadV1(kinds: [string, ...string[]] = ["invoice", "quote"], kind?: string) {
  return defineWorkflow("classify-thread")
    .input({ thread: ref(EmailThread) })
    .then(classify(kinds, kind))
    .then(confirm, ({ steps }) => ({ kind: steps.classify.kind }))
    .then(record)
}

/** Each release is its own host, over the storage and queues every release shares. */
function release(workflows: readonly WorkflowDefinition[], shared: SharedServices) {
  return new SixbHost({
    id: "definition-changes",
    ontology: [EmailThread],
    broker: shared.broker,
    storage: shared.storage,
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    queues: shared.queues,
    workflows,
  })
}

interface SharedServices {
  readonly storage: InMemoryStorage
  readonly queues: InMemoryQueues
  readonly broker: InMemoryBroker
}

function sharedServices(): SharedServices {
  return {
    storage: new InMemoryStorage(),
    queues: new InMemoryQueues(),
    broker: new InMemoryBroker(),
  }
}

const workers: WorkflowWorker[] = []

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.stop().catch(() => {})
})

async function startWorker(host: SixbHost): Promise<WorkflowWorker> {
  const worker = new WorkflowWorker(host)
  workers.push(worker)
  await worker.start()
  return worker
}

async function waitFor<T>(fn: () => Promise<T>, predicate: (value: T) => boolean): Promise<T> {
  for (let turn = 0; turn < 5_000; turn++) {
    const value = await fn()
    if (predicate(value)) return value

    // Between event-loop turns, not on a timer: it also works while timers are faked.
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  throw new Error("[Test] Timed out waiting for the run.")
}

function readRun(host: SixbHost, runId: string) {
  return host.storage.workflowRuns!.getById({ projectId: host.id, id: runId })
}

async function readNodes(host: SixbHost, runId: string): Promise<string[]> {
  const { nodes } = await host.storage.workflowRuns!.nodes.list({
    projectId: host.id,
    workflowRunId: runId,
    order: "asc",
  })
  return nodes.map((node) => `${node.nodeId}:${node.status}`)
}

/**
 * Runs the workflow on the first release until it waits on its agent step, stops that worker, then
 * ends the step as the agent worker does: its output and the run's wake in one transaction.
 */
async function waitForAgentStep(
  host: SixbHost,
  workflow: WorkflowDefinition,
  runId: string,
  stepIndex = 1
) {
  const worker = await startWorker(host)
  await createTestSixb(host).workflows.requestById({
    workflowId: workflow.id,
    runId,
    input: { thread },
  })
  await waitFor(
    () => readRun(host, runId),
    (run) => run?.status === "waiting"
  )
  await worker.stop()

  const projectId = host.id
  const nodeRunId = `${runId}:node:${stepIndex}`
  // The agent worker's claim, which gives the node its token.
  const token = (await host.storage.workflowRuns!.agentNodes.claimNext({ projectId }))?.run
    .execution?.token
  if (!token) throw new Error("[Test] Expected the agent node to be claimed.")

  await host.storage.transaction(async (tx) => {
    const runs = tx.workflowRuns!

    await runs.agentNodes.finish({
      projectId,
      nodeRunId,
      executionToken: token,
      status: "succeeded",
    })
    await runs.nodes.finish({
      projectId,
      id: nodeRunId,
      status: "succeeded",
      output: { confirmed: true },
    })
    await runs.wake({ projectId, id: runId, nodeRunId })
  })
}

/** What the agent worker does once its step's end committed: ask for the run's resume. */
async function requestResume(host: SixbHost, runId: string): Promise<void> {
  const run = await readRun(host, runId)
  if (!run) throw new Error(`[Test] Workflow run '${runId}' does not exist.`)

  await enqueueWorkflowResume(host.queues.workflows, { projectId: host.id, run })
}

describe("a deploy that changes a workflow while a run waits on an agent step", () => {
  test("a compatible change resumes the run, which records the shape it now runs on", async () => {
    const shared = sharedServices()
    const before = classifyThreadV1()
    const v1 = release([before], shared)
    await waitForAgentStep(v1, before, "thread-1")

    // The new release adds a kind, and a step at the end.
    const after = defineWorkflow("classify-thread")
      .input({ thread: ref(EmailThread) })
      .then(classify(["invoice", "quote", "other"]))
      .then(confirm, ({ steps }) => ({ kind: steps.classify.kind }))
      .then(record)
      .then(
        defineWorkflowStep("archive")
          .input({ recorded: "boolean" })
          .output({})
          .run(() => ({}))
      )
    const v2 = release([after], shared)
    await startWorker(v2)
    await requestResume(v2, "thread-1")

    const run = await waitFor(
      () => readRun(v2, "thread-1"),
      (value) => value?.status !== "waiting" && value?.status !== "running"
    )
    expect(run).toMatchObject({
      status: "succeeded",
      definitionHash: shapeHash(after),
      currentNodeIndex: 3,
    })
    expect(await readNodes(v2, "thread-1")).toEqual([
      "classify:succeeded",
      "confirm-classification:succeeded",
      "record:succeeded",
      "archive:succeeded",
    ])

    // Both shapes are on record, for whatever reads a run's hash back.
    const definitions = v2.storage.workflowRuns!.definitions
    await expect(
      definitions.get({ projectId: v2.id, hash: shapeHash(before) })
    ).resolves.toMatchObject({ workflowId: "classify-thread" })
    await expect(
      definitions.get({ projectId: v2.id, hash: shapeHash(after) })
    ).resolves.toMatchObject({ shape: { nodes: [{}, {}, {}, {}] } })
  })

  test("a node inserted before the agent step fails the run, naming the node that moved", async () => {
    // Guard proof: remove `assertStartedNodesUnchanged` from `createForAgentNodeResume`; the run
    // fails as `workflow.node_failed` instead, with no word of the node that moved.
    const shared = sharedServices()
    const before = classifyThreadV1()
    const v1 = release([before], shared)
    await waitForAgentStep(v1, before, "thread-1")

    const after = defineWorkflow("classify-thread")
      .input({ thread: ref(EmailThread) })
      .then(classify(["invoice", "quote"]))
      .then(checkSender, ({ input }) => ({ thread: input.thread }))
      .then(confirm, ({ steps }) => ({ kind: steps.classify.kind }))
      .then(record)
    const v2 = release([after], shared)
    await startWorker(v2)
    await requestResume(v2, "thread-1")

    const run = await waitFor(
      () => readRun(v2, "thread-1"),
      (value) => value?.status === "failed"
    )
    expect(run?.error).toMatchObject({
      code: "workflow.definition_changed",
      message:
        "The workflow changed in a way this run can't resume on. Node 2, agent 'confirm-classification', is now step 'check-sender'.",
      retryable: false,
      // Removal proof: drop `reason` from `workflowDefinitionChanged`'s details; the run's page
      // then says only where it failed.
      details: {
        workflowId: "classify-thread",
        workflowRunId: "thread-1",
        nodeId: "confirm-classification",
        nodeIndex: 1,
        reason: "Node 2, agent 'confirm-classification', is now step 'check-sender'.",
      },
    })
    expect(run?.definitionHash).toBe(shapeHash(before))
    expect(await readNodes(v2, "thread-1")).toEqual([
      "classify:succeeded",
      "confirm-classification:succeeded",
    ])

    const finished = await v2.events.read({ types: ["workflow.run.finished"] })
    expect(finished.map((event) => event.payload)).toMatchObject([
      { runId: "thread-1", status: "failed", error: { code: "workflow.definition_changed" } },
    ])
  })

  test("an output the run stored that no longer fits fails the run, naming its node", async () => {
    // Guard proof: read `restoreCompletedNodeOutput` without `whereStoredValuesFit`; the run fails
    // as `workflow.node_failed`, naming the node it waited on, not the one whose output moved.
    const shared = sharedServices()
    const before = classifyThreadV1(["invoice", "quote"], "quote")
    const v1 = release([before], shared)
    await waitForAgentStep(v1, before, "thread-1")

    // `quote` is gone from the kinds: what `classify` returned can't be read back.
    const v2 = release([classifyThreadV1(["invoice", "other"])], shared)
    await startWorker(v2)
    await requestResume(v2, "thread-1")

    const run = await waitFor(
      () => readRun(v2, "thread-1"),
      (value) => value?.status === "failed"
    )
    expect(run?.error).toMatchObject({
      code: "workflow.definition_changed",
      message: expect.stringContaining(
        'Node 1, step \'classify\', returned an output that no longer fits its schema. Property Workflow "classify-thread" step "classify" output.kind must match a declared enum value.'
      ),
      details: { nodeId: "classify", nodeIndex: 0 },
    })
  })
})

describe("a deploy while a run waits past nodes its conditions skipped", () => {
  /** Classify, end if it is other, check the sender of an invoice, then wait on an agent step. */
  function routed(
    options: { readonly checks?: "invoice" | "quote"; readonly ends?: boolean } = {}
  ) {
    const classified = defineWorkflow("classify-thread")
      .input({ thread: ref(EmailThread) })
      .then(classify(["invoice", "quote", "other"], "quote"))
    const ended =
      options.ends === false
        ? classified
        : classified.endIf(({ steps }) => steps.classify.p.kind.eq("other"))

    return ended
      .if(({ steps }) => steps.classify.p.kind.eq(options.checks ?? "invoice"))
      .then(checkSender, ({ input }) => ({ thread: input.thread }))
      .then(confirm, ({ steps }) => ({ kind: steps.classify.kind }))
      .then(record)
  }

  test("keeps the skips when their nodes keep their place, whatever their conditions now say", async () => {
    const shared = sharedServices()
    const before = routed()
    const v1 = release([before], shared)
    await waitForAgentStep(v1, before, "thread-1", 3)

    // The new release checks the sender of a quote: this run's skip stands.
    const v2 = release([routed({ checks: "quote" })], shared)
    await startWorker(v2)
    await requestResume(v2, "thread-1")

    const run = await waitFor(
      () => readRun(v2, "thread-1"),
      (value) => value?.status !== "waiting" && value?.status !== "running"
    )
    expect(run?.status).toBe("succeeded")
    expect(await readNodes(v2, "thread-1")).toEqual([
      "classify:succeeded",
      "end:skipped",
      "check-sender:skipped",
      "confirm-classification:succeeded",
      "record:succeeded",
    ])
  })

  // Make `startedNodesChange` pass over the node runs recorded `skipped` to watch the failure name
  // the agent step the run waits on, not the skipped node that moved.
  test("fails the run when a skipped node moved, naming it", async () => {
    const shared = sharedServices()
    const before = routed()
    const v1 = release([before], shared)
    await waitForAgentStep(v1, before, "thread-1", 3)

    const v2 = release([routed({ ends: false })], shared)
    await startWorker(v2)
    await requestResume(v2, "thread-1")

    const run = await waitFor(
      () => readRun(v2, "thread-1"),
      (value) => value?.status === "failed"
    )
    expect(run?.error).toMatchObject({
      code: "workflow.definition_changed",
      message:
        "The workflow changed in a way this run can't resume on. Node 2, end 'end', is now step 'check-sender'.",
      details: { nodeId: "end", nodeIndex: 1 },
    })
  })
})

describe("what a stored output fits", () => {
  test("a field added to an output the run returned fails it: every field is required", async () => {
    const shared = sharedServices()
    const before = classifyThreadV1()
    const v1 = release([before], shared)
    await waitForAgentStep(v1, before, "thread-1")

    const after = defineWorkflow("classify-thread")
      .input({ thread: ref(EmailThread) })
      .then(
        defineWorkflowStep("classify")
          .input({ thread: ref(EmailThread) })
          .output({ kind: stringEnum(["invoice", "quote"]), confidence: "double" })
          .run(() => ({ kind: "invoice", confidence: 1 }))
      )
      .then(confirm, ({ steps }) => ({ kind: steps.classify.kind }))
      .then(record)
    const v2 = release([after], shared)
    await startWorker(v2)
    await requestResume(v2, "thread-1")

    const run = await waitFor(
      () => readRun(v2, "thread-1"),
      (value) => value?.status === "failed"
    )
    expect(run?.error).toMatchObject({
      code: "workflow.definition_changed",
      details: { nodeId: "classify", nodeIndex: 0 },
    })
  })
})

describe("a run whose worker was lost before a deploy", () => {
  test("a deploy that moved its running node fails it, and the node with it", async () => {
    // Guard proof: remove `assertStartedNodesUnchanged` from `recoverRunning`; the history check
    // fails the run as `internal.unexpected`.
    const releases: (() => void)[] = []
    const loadThread = defineWorkflowStep("load-thread")
      .input({ thread: ref(EmailThread) })
      .output({ thread: ref(EmailThread) })
      .run(async ({ input }) => {
        await new Promise<void>((resolve) => releases.push(resolve))
        return { thread: input.thread }
      })
    const before = defineWorkflow("classify-thread")
      .input({ thread: ref(EmailThread) })
      .then(loadThread)
      .then(classify(["invoice", "quote"]))
    const shared = sharedServices()
    const v1 = release([before], shared)

    jest.useFakeTimers()
    const worker = await startWorker(v1)
    await createTestSixb(v1).workflows.requestById({
      workflowId: before.id,
      runId: "thread-1",
      input: { thread },
    })
    await waitFor(
      async () => releases.length,
      (started) => started === 1
    )

    // The deploy stops the worker mid-step: the run stays running, its node with it.
    const stopping = worker.stop()
    releases[0]?.()
    await stopping
    expect(await readNodes(v1, "thread-1")).toEqual(["load-thread:running"])

    const after = defineWorkflow("classify-thread")
      .input({ thread: ref(EmailThread) })
      .then(checkSender)
      .then(classify(["invoice", "quote"]))
    const v2 = release([after], shared)
    jest.advanceTimersByTime(1_000)
    await startWorker(v2)

    const run = await waitFor(
      () => readRun(v2, "thread-1"),
      (value) => value?.status === "failed"
    )
    expect(run?.error).toMatchObject({
      code: "workflow.definition_changed",
      details: { nodeId: "load-thread", nodeIndex: 0 },
    })
    expect(await readNodes(v2, "thread-1")).toEqual(["load-thread:failed"])
  })
})

describe("a run of a workflow the worker doesn't define", () => {
  test("goes back to the queue, never ends, and a worker that defines it runs it", async () => {
    // Guard proof: drop `definitionHashes` from the worker's claim; the old worker starts the run
    // and fails it as an unknown workflow.
    const shared = sharedServices()
    const workflow = classifyThreadV1()
    const triage = defineWorkflow("triage")
      .input({})
      .then(record, () => ({ confirmed: true }))

    // A run of `classify-thread` is requested by the newer release...
    const newer = release([workflow, triage], shared)
    await createTestSixb(newer).workflows.requestById({
      workflowId: workflow.id,
      runId: "thread-1",
      input: { thread },
    })

    // ...and reaches a worker of the older one first, which only knows `triage`.
    const retries: QueueRetryInput[] = []
    const retry = shared.queues.workflows.retry.bind(shared.queues.workflows)
    shared.queues.workflows.retry = (input) => {
      retries.push(input)
      return retry(input)
    }

    jest.useFakeTimers()
    const older = release([triage], shared)
    const oldWorker = await startWorker(older)
    await waitFor(
      async () => retries.length,
      (count) => count === 1
    )
    await oldWorker.stop()

    expect(Date.parse(retries[0]!.availableAt!) - Date.now()).toBeGreaterThanOrEqual(5_000)
    await expect(readRun(newer, "thread-1")).resolves.toMatchObject({
      status: "queued",
      attempt: 0,
    })
    expect((await readRun(newer, "thread-1"))?.error).toBeUndefined()

    jest.advanceTimersByTime(5_000)
    await startWorker(newer)
    await expect(
      waitFor(
        () => readRun(newer, "thread-1"),
        (run) => run?.status === "waiting"
      )
    ).resolves.toMatchObject({ definitionHash: shapeHash(workflow) })
  })

  test("a waiting one is left to the runs pass, with every try of its resume", async () => {
    // Guard proof: throw the put-back from `resumeDelivery` instead of `leaveWaitingRun`; the job
    // is retried, and its next delivery is attempt 2.
    const shared = sharedServices()
    const workflow = classifyThreadV1()
    const v1 = release([workflow], shared)
    await waitForAgentStep(v1, workflow, "thread-1")

    const attempts: number[] = []
    const settled: string[] = []
    const lane = shared.queues.workflows
    const claim = lane.claim.bind(lane)
    lane.claim = async (input) => {
      const claimed = await claim(input)
      attempts.push(...claimed.map((job) => job.job.attempt))
      return claimed
    }
    const complete = lane.complete.bind(lane)
    lane.complete = (input) => {
      settled.push(input.jobId)
      return complete(input)
    }

    // The deploy removed the workflow. Its worker completes the resume job, and leaves the run.
    const triage = defineWorkflow("triage")
      .input({})
      .then(record, () => ({ confirmed: true }))
    const v2 = release([triage], shared)
    const worker = await startWorker(v2)
    await requestResume(v2, "thread-1")
    await waitFor(
      async () => settled.length,
      (count) => count === 1
    )

    await expect(readRun(v2, "thread-1")).resolves.toMatchObject({ status: "waiting" })
    expect(await readNodes(v2, "thread-1")).toEqual([
      "classify:succeeded",
      "confirm-classification:succeeded",
    ])

    // The runs pass asks again, with a fresh job: its delivery is a first try again.
    const wakeAt = (await readRun(v2, "thread-1"))!.wait!.wakeAt!
    await republishLostRuns({
      projectId: v2.id,
      storage: shared.storage,
      queues: shared.queues,
      events: v2.events,
      now: new Date(wakeAt.getTime() + 60_000),
    })
    await waitFor(
      async () => settled.length,
      (count) => count === 2
    )
    await worker.stop()

    expect(attempts).toEqual([1, 1])
  })

  test("one still due a week later ends cancelled, through the runs pass", async () => {
    // The week rule is the runs pass's (PR 0): this proves a removed workflow's run reaches it.
    const shared = sharedServices()
    const workflow = classifyThreadV1()
    const v1 = release([workflow], shared)
    await waitForAgentStep(v1, workflow, "thread-1")
    await requestResume(v1, "thread-1")

    // The deploy removed the workflow: its agent step ended, and no worker resumes the run.
    const triage = defineWorkflow("triage")
      .input({})
      .then(record, () => ({ confirmed: true }))
    const v2 = release([triage], shared)
    const wakeAt = (await readRun(v2, "thread-1"))!.wait!.wakeAt!
    const pass = (now: Date) =>
      republishLostRuns({
        projectId: v2.id,
        storage: shared.storage,
        queues: shared.queues,
        events: v2.events,
        now,
      })

    // A day on, it is still asked for again.
    await expect(pass(new Date(wakeAt.getTime() + DAY_MS))).resolves.toEqual({
      republished: 1,
      settled: 0,
    })
    await expect(readRun(v2, "thread-1")).resolves.toMatchObject({ status: "waiting" })

    await expect(pass(new Date(wakeAt.getTime() + 7 * DAY_MS))).resolves.toEqual({
      republished: 0,
      settled: 1,
    })
    await expect(readRun(v2, "thread-1")).resolves.toMatchObject({
      status: "cancelled",
      error: {
        code: "runtime.cancelled",
        message:
          "Execution was cancelled. It was due a week ago and never resumed: what it would do next is too late now.",
      },
    })
    expect(await readNodes(v2, "thread-1")).toEqual([
      "classify:succeeded",
      "confirm-classification:succeeded",
    ])
  })
})

describe("a rolling deploy", () => {
  /**
   * The older release's workers are up first; the newer one's start a run, which waits on its
   * agent step. A node the newer release added before that step is one the older one doesn't have.
   */
  async function startedByTheNewerRelease() {
    const shared = sharedServices()
    const older = release([classifyThreadV1()], shared)
    const newerWorkflow = defineWorkflow("classify-thread")
      .input({ thread: ref(EmailThread) })
      .then(classify(["invoice", "quote"]))
      .then(checkSender, ({ input }) => ({ thread: input.thread }))
      .then(confirm, ({ steps }) => ({ kind: steps.classify.kind }))
      .then(record)
    const newer = release([newerWorkflow], shared)

    jest.useFakeTimers()
    await (await startWorker(older)).stop()
    jest.advanceTimersByTime(60_000)
    await waitForAgentStep(newer, newerWorkflow, "thread-1", 2)
    await requestResume(newer, "thread-1")

    return { shared, older, newer, newerWorkflow }
  }

  test("an older worker leaves the newer release's run to it", async () => {
    // Guard proof: drop `unlessNewerRelease` from `createForResume`; the older worker fails the run
    // with `workflow.definition_changed`.
    const { shared, older, newer, newerWorkflow } = await startedByTheNewerRelease()
    const settled: string[] = []
    const complete = shared.queues.workflows.complete.bind(shared.queues.workflows)
    shared.queues.workflows.complete = (input) => {
      settled.push(input.jobId)
      return complete(input)
    }

    const oldWorker = await startWorker(older)
    await waitFor(
      async () => settled.length,
      (count) => count === 1
    )
    await oldWorker.stop()
    await expect(readRun(older, "thread-1")).resolves.toMatchObject({
      status: "waiting",
      definitionHash: shapeHash(newerWorkflow),
    })

    // The runs pass asks again, and a worker of the newer release takes it.
    jest.advanceTimersByTime(60_000)
    await republishLostRuns({
      projectId: newer.id,
      storage: shared.storage,
      queues: shared.queues,
      events: newer.events,
      now: new Date(),
    })
    await startWorker(newer)
    await expect(
      waitFor(
        () => readRun(newer, "thread-1"),
        (run) => run?.status === "succeeded"
      )
    ).resolves.toMatchObject({ definitionHash: shapeHash(newerWorkflow) })
  })

  test("an older worker that takes back a newer release's run puts it back, spending nothing", async () => {
    // Guard proof: make `spendsAttempt` in worker.ts return true; each of the two put-backs
    // spends an attempt.
    const releases: (() => void)[] = []
    const loadThread = defineWorkflowStep("load-thread")
      .input({ thread: ref(EmailThread) })
      .output({ thread: ref(EmailThread) })
      .run(async ({ input }) => {
        await new Promise<void>((resolve) => releases.push(resolve))
        return { thread: input.thread }
      })
    const newerWorkflow = defineWorkflow("classify-thread")
      .input({ thread: ref(EmailThread) })
      .then(loadThread)
      .then(classify(["invoice", "quote"]))
    const shared = sharedServices()
    const older = release([classifyThreadV1()], shared)
    const newer = release([newerWorkflow], shared)

    jest.useFakeTimers()
    await (await startWorker(older)).stop()
    jest.advanceTimersByTime(60_000)

    // The newer release starts the run, and its worker is stopped mid-step.
    const newWorker = await startWorker(newer)
    await createTestSixb(newer).workflows.requestById({
      workflowId: newerWorkflow.id,
      runId: "thread-1",
      input: { thread },
    })
    await waitFor(
      async () => releases.length,
      (started) => started === 1
    )
    const stopping = newWorker.stop()
    releases[0]?.()
    await stopping
    const handedBack = await readRun(newer, "thread-1")

    // An older worker takes it back, twice during the rollout, and leaves it each time.
    const retries: QueueRetryInput[] = []
    const retry = shared.queues.workflows.retry.bind(shared.queues.workflows)
    shared.queues.workflows.retry = (input) => {
      retries.push(input)
      return retry(input)
    }
    jest.advanceTimersByTime(1_000)
    const oldWorker = await startWorker(older)
    for (const [count, delayMs] of [
      [1, 0],
      [2, 10_000],
    ] as const) {
      jest.advanceTimersByTime(delayMs)
      await waitFor(
        async () => retries.length,
        (seen) => seen === count
      )
    }
    await oldWorker.stop()

    await expect(readRun(older, "thread-1")).resolves.toMatchObject({
      status: "running",
      attempt: handedBack!.attempt,
      definitionHash: shapeHash(newerWorkflow),
    })
    expect(await readNodes(older, "thread-1")).toEqual(["load-thread:running"])
  })

  test("past the deploy window, it is a rollback: the run fails", async () => {
    const { older } = await startedByTheNewerRelease()
    jest.advanceTimersByTime(ROLLING_DEPLOY_WINDOW_MS)

    await startWorker(older)
    const run = await waitFor(
      () => readRun(older, "thread-1"),
      (value) => value?.status === "failed"
    )
    expect(run?.error).toMatchObject({
      code: "workflow.definition_changed",
      details: { nodeId: "check-sender", nodeIndex: 1 },
    })
  })
})

describe("a deploy that changes a workflow while a run sleeps", () => {
  const remind = defineWorkflowStep("remind")
    .input({ kind: "string" })
    .output({ reminded: "string" })
    .run(({ input }) => ({ reminded: input.kind }))
  const archive = defineWorkflowStep("archive")
    .input({ reminded: "string" })
    .output({})
    .run(() => ({}))
  const draft = () =>
    defineWorkflow("follow-up")
      .input({ thread: ref(EmailThread) })
      .then(classify(["invoice", "quote"]))

  /** Classify, sleep an hour, remind: the workflow as it was when the run started. */
  const followUp = () =>
    draft()
      .sleep(60 * 60_000)
      .then(remind)
  /** A step added after the sleep: nothing the run did moves. */
  const followUpThenArchive = () => followUp().then(archive)
  /** A step added before the sleep: the sleep the run is in moves. */
  const followUpAfterCheck = () =>
    draft()
      .then(checkSender, ({ input }) => ({ thread: input.thread }))
      .sleep(60 * 60_000)
      .then(remind, ({ steps }) => ({ kind: steps.classify.kind }))

  /** Runs the workflow on the first release until it sleeps, then stops that worker. */
  async function waitForSleep(host: SixbHost, runId: string) {
    const worker = await startWorker(host)
    await createTestSixb(host).workflows.requestById({
      workflowId: "follow-up",
      runId,
      input: { thread },
    })
    await waitFor(
      () => readRun(host, runId),
      (run) => run?.status === "waiting"
    )
    await worker.stop()
  }

  /** The hour passes: the run is due now, and its resume is asked for. */
  async function wakeUp(host: SixbHost, runId: string, sleepIndex: number) {
    const due = await host.storage.workflowRuns!.wake({
      projectId: host.id,
      id: runId,
      nodeRunId: `${runId}:node:${sleepIndex}`,
    })
    await enqueueWorkflowResume(host.queues.workflows, { projectId: host.id, run: due!.run })
  }

  test("a compatible change resumes the run once its sleep is over, on the new shape", async () => {
    const shared = sharedServices()
    const v1 = release([followUp()], shared)
    await waitForSleep(v1, "thread-1")

    const after = followUpThenArchive()
    const v2 = release([after], shared)
    await startWorker(v2)
    await wakeUp(v2, "thread-1", 1)

    const run = await waitFor(
      () => readRun(v2, "thread-1"),
      (value) => value?.status !== "waiting" && value?.status !== "running"
    )
    expect(run).toMatchObject({ status: "succeeded", definitionHash: shapeHash(after) })
    expect(await readNodes(v2, "thread-1")).toEqual([
      "classify:succeeded",
      "sleep:succeeded",
      "remind:succeeded",
      "archive:succeeded",
    ])
  })

  // Remove `assertStartedNodesUnchanged` from `createForTimedResume` to watch the run resume
  // through the inserted step instead.
  test("a node inserted before the sleep fails the run, naming the sleep", async () => {
    const shared = sharedServices()
    const v1 = release([followUp()], shared)
    await waitForSleep(v1, "thread-1")

    const v2 = release([followUpAfterCheck()], shared)
    await startWorker(v2)
    await wakeUp(v2, "thread-1", 1)

    const run = await waitFor(
      () => readRun(v2, "thread-1"),
      (value) => value?.status === "failed"
    )
    expect(run?.error).toMatchObject({
      code: "workflow.definition_changed",
      message:
        "The workflow changed in a way this run can't resume on. Node 2, sleep 'sleep', is now step 'check-sender'.",
      details: { nodeRunId: "thread-1:node:1" },
    })
    expect(await readNodes(v2, "thread-1")).toEqual(["classify:succeeded", "sleep:failed"])
  })
})

describe("a deploy that changes a step's input while the step waits for its next attempt", () => {
  /** Fails its first attempt, which then waits a minute for its next: the run parks. */
  const failOnce = ({ attempt }: { readonly attempt: number }) => {
    if (attempt === 1) throw Object.assign(new Error("503"), { status: 503 })
    return {}
  }
  const notify = () => defineWorkflowStep("notify", { retry: { attempts: 2, backoffMs: 60_000 } })

  /** The step is given a `recipient`. */
  const toRecipient = () =>
    defineWorkflow("follow-up")
      .input({ thread: ref(EmailThread) })
      .then(
        notify()
          .input({ thread: ref(EmailThread), recipient: "string" })
          .output({})
          .run(failOnce),
        ({ input }) => ({ thread: input.thread, recipient: "alice@example.com" })
      )
  /** `recipient` is now `to`: what the step was given before can't be read back. */
  const to = () =>
    defineWorkflow("follow-up")
      .input({ thread: ref(EmailThread) })
      .then(
        notify()
          .input({ thread: ref(EmailThread), to: "string" })
          .output({})
          .run(failOnce),
        ({ input }) => ({ thread: input.thread, to: "bob@example.com" })
      )

  /** Runs the workflow on `host` until its step waits for its next attempt, then stops. */
  async function waitForNextAttempt(host: SixbHost) {
    const worker = await startWorker(host)
    await createTestSixb(host).workflows.requestById({
      workflowId: "follow-up",
      runId: "thread-1",
      input: { thread },
    })
    await waitFor(
      () => readRun(host, "thread-1"),
      (run) => run?.status === "waiting"
    )
    await worker.stop()
  }

  /** The minute passes: the run is due now, and its resume is asked for. */
  async function wakeUp(host: SixbHost) {
    const due = await host.storage.workflowRuns!.wake({
      projectId: host.id,
      id: "thread-1",
      nodeRunId: "thread-1:node:0",
    })
    await enqueueWorkflowResume(host.queues.workflows, { projectId: host.id, run: due!.run })
  }

  // Removal proof: drop `assertRecordedStepInputFits` from `createForTimedResume`; the step's
  // `restore` refuses the input once the run was taken up, and the run fails as
  // `workflow.node_failed`, a failure of the step's own.
  test("an input the step was given that no longer fits fails the run, without quoting it", async () => {
    const shared = sharedServices()
    await waitForNextAttempt(release([toRecipient()], shared))

    const v2 = release([to()], shared)
    await startWorker(v2)
    await wakeUp(v2)

    const run = await waitFor(
      () => readRun(v2, "thread-1"),
      (value) => value?.status === "failed"
    )
    expect(run?.error).toMatchObject({
      code: "workflow.definition_changed",
      message:
        "The workflow changed in a way this run can't resume on. Node 1, step 'notify', was given an input that no longer fits its schema.",
      details: { nodeRunId: "thread-1:node:0", nodeId: "notify" },
    })
    expect(JSON.stringify(run?.error)).not.toContain("alice@example.com")
    expect(await readNodes(v2, "thread-1")).toEqual(["notify:failed"])
  })

  // Removal proof: drop `assertRecordedStepInputFits` from `createForTimedResume`; the step's
  // `restore` finds the input after the run was taken up, and the older worker fails the run.
  test("an older worker leaves a run the newer release parked to it", async () => {
    const shared = sharedServices()
    const older = release([to()], shared)
    const newerWorkflow = toRecipient()
    const newer = release([newerWorkflow], shared)
    const settled: string[] = []
    const complete = shared.queues.workflows.complete.bind(shared.queues.workflows)
    shared.queues.workflows.complete = (input) => {
      settled.push(input.jobId)
      return complete(input)
    }

    jest.useFakeTimers()
    await (await startWorker(older)).stop()
    jest.advanceTimersByTime(60_000)
    await waitForNextAttempt(newer)
    const parked = settled.length

    await startWorker(older)
    await wakeUp(older)
    await waitFor(
      async () => ({ settled: settled.length, run: await readRun(older, "thread-1") }),
      (seen) => seen.settled === parked + 1 || seen.run?.status === "failed"
    )

    await expect(readRun(older, "thread-1")).resolves.toMatchObject({
      status: "waiting",
      definitionHash: shapeHash(newerWorkflow),
    })
    expect(await readNodes(older, "thread-1")).toEqual(["notify:waiting"])
  })

  // Removal proof: drop `assertRecordedStepInputFits` from `recoverRunning`; the step's `restore`
  // refuses the input once the run was taken back, and the older worker fails the run.
  test("an older worker that takes back a newer release's running step puts it back", async () => {
    const releases: (() => void)[] = []
    const newerWorkflow = defineWorkflow("follow-up")
      .input({ thread: ref(EmailThread) })
      .then(
        notify()
          .input({ thread: ref(EmailThread), recipient: "string" })
          .output({})
          .run(async () => {
            await new Promise<void>((resolve) => releases.push(resolve))
            return {}
          }),
        ({ input }) => ({ thread: input.thread, recipient: "alice@example.com" })
      )
    const shared = sharedServices()
    const older = release([to()], shared)
    const newer = release([newerWorkflow], shared)

    jest.useFakeTimers()
    await (await startWorker(older)).stop()
    jest.advanceTimersByTime(60_000)

    // The newer release starts the step, and its worker is stopped mid-attempt.
    const newWorker = await startWorker(newer)
    await createTestSixb(newer).workflows.requestById({
      workflowId: "follow-up",
      runId: "thread-1",
      input: { thread },
    })
    await waitFor(
      async () => releases.length,
      (started) => started === 1
    )
    const stopping = newWorker.stop()
    releases[0]?.()
    await stopping

    const retries: QueueRetryInput[] = []
    const retry = shared.queues.workflows.retry.bind(shared.queues.workflows)
    shared.queues.workflows.retry = (input) => {
      retries.push(input)
      return retry(input)
    }
    jest.advanceTimersByTime(1_000)
    const oldWorker = await startWorker(older)
    await waitFor(
      async () => ({ retries: retries.length, run: await readRun(older, "thread-1") }),
      (seen) => seen.retries === 1 || seen.run?.status === "failed"
    )
    await oldWorker.stop()

    await expect(readRun(older, "thread-1")).resolves.toMatchObject({
      status: "running",
      definitionHash: shapeHash(newerWorkflow),
    })
    expect(await readNodes(older, "thread-1")).toEqual(["notify:running"])
  })
})
