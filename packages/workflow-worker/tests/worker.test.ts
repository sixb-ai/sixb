import { afterEach, describe, expect, jest, test } from "bun:test"
import {
  type ActionDefinition,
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
  type SixbErrorContext,
  type SixbErrorHandler,
  SixbHost,
  type WorkflowDefinition,
} from "@sixb/core"
import { flushSixbErrors } from "@sixb/core/internal/error-reporting"
import { createSixbError } from "@sixb/core/internal/errors"
import { LOGS_STREAM } from "@sixb/core/internal/logging"
import { enqueueWorkflowResume } from "@sixb/core/internal/workflows"
import { type DecisionModel, decisionOutput, type LanguageModel, question } from "@sixb/core/models"
import type { ClaimedQueueJob, WorkflowQueueJob } from "@sixb/core/queues"
import {
  claimTestRun,
  createTestSixb,
  createTestWorkflowExecution,
  type TestExecutionHost,
  testRunExecution,
} from "@sixb/core/testing"
import { WorkflowWorker } from "../src"

// A fake-timer test that times out never reaches its own cleanup; keep it from leaking.
afterEach(() => {
  jest.useRealTimers()
})

const Transaction = defineObjectType({
  id: "Transaction",
  name: "Transaction",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const findBestInvoice = defineWorkflowStep("find-best-invoice")
  .input({
    transaction: ref(Transaction),
  })
  .output({
    invoice: ref(Invoice),
  })
  .run(() => ({
    invoice: { objectTypeId: "Invoice", primaryId: "inv_1" },
  }))

/** Each attempt waits until the test calls the release it pushed. */
const gatedStepReleases: (() => void)[] = []
const gatedStep = defineWorkflowStep("gated-step")
  .input({})
  .output({})
  .run(async () => {
    await new Promise<void>((resolve) => {
      gatedStepReleases.push(resolve)
    })
    return {}
  })

const workflowExplosion = new Error("workflow exploded")
const failingStep = defineWorkflowStep("explode", { retry: { attempts: 1 } })
  .input({
    transaction: ref(Transaction),
  })
  .output({
    invoice: ref(Invoice),
  })
  .run(() => {
    throw workflowExplosion
  })

// The worker parks at an agent node; the model is checked at startup but never called.
const agentStepModel: LanguageModel = {
  providerId: "test",
  modelId: "test-model",
  definition: { kind: "language", providerId: "test", modelId: "test-model", capabilities: {} },
  async stream() {
    throw new Error("The agent step's model must not be called.")
  },
}

const resolveInvoice = defineAgentStep("resolve-invoice", {
  model: agentStepModel,
  instructions: "Resolve the invoice for the transaction.",
})
  .input({ transaction: ref(Transaction) })
  .output({ invoice: ref(Invoice) })
  .prompt(({ input }) => `Resolve transaction '${input.transaction.primaryId}'.`)

const workers: WorkflowWorker[] = []

class InspectableWorkflowWorker extends WorkflowWorker {
  decideExecutionError(claimed: ClaimedQueueJob<WorkflowQueueJob>, error: unknown) {
    return this.onExecutionError(claimed, error)
  }

  claimDelivery(claimed: ClaimedQueueJob<WorkflowQueueJob>) {
    return this.claimRun(claimed, testRunExecution(claimed.job.payload.runId, "inspected"))
  }
}

/** A delivery of a run's resume job, as a claim hands it over. */
function resumeDelivery(
  projectId: string,
  runId: string,
  attempt: number
): ClaimedQueueJob<WorkflowQueueJob> {
  const now = new Date().toISOString()

  return {
    leaseId: `lease:${runId}`,
    claimedAt: now,
    leaseExpiresAt: now,
    job: {
      id: `${runId}:resume`,
      projectId,
      createdAt: now,
      availableAt: now,
      attempt,
      type: "workflow.run.resume.requested",
      payload: { runId, nodeRunId: `${runId}:node:1` },
    },
  }
}

afterEach(async () => {
  for (const worker of workers) {
    await worker.stop().catch(() => {})
  }
  workers.length = 0
})

function createSixb(options: {
  readonly workflows?: readonly WorkflowDefinition[]
  readonly actions?: readonly ActionDefinition[]
  readonly onError?: SixbErrorHandler
}) {
  return new SixbHost({
    id: "workflow-worker-tests",
    ontology: [Transaction, Invoice],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
    onError: options.onError,
    actions: options.actions ?? [],
    workflows: options.workflows ?? [],
  })
}

async function requestWorkflowRun(
  sixb: TestExecutionHost,
  workflow: WorkflowDefinition,
  runId: string,
  input: Readonly<Record<string, unknown>>
): Promise<void> {
  await createTestSixb(sixb).workflows.requestById({ workflowId: workflow.id, runId, input })
}

async function waitFor<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 2_000
): Promise<T> {
  const startedAt = Date.now()

  while (Date.now() - startedAt < timeoutMs) {
    const value = await fn()
    if (predicate(value)) {
      return value
    }

    // Between event-loop turns rather than on a timer, so it also works while timers are faked.
    // The clock is frozen then, and the test's own timeout bounds the wait instead.
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  throw new Error("Timed out waiting for condition.")
}

describe("WorkflowWorker", () => {
  test("ordinary workflow steps persist typed decisions under the workflow attempt", async () => {
    // Removal proof: omit modelExecution in the worker binding; evaluation must fail.
    const questions = { urgent: question.probability("Does this require immediate intervention?") }
    const model: DecisionModel = {
      providerId: "test",
      modelId: "decision",
      definition: {
        kind: "decision",
        providerId: "test",
        modelId: "decision",
        capabilities: { questions: ["probability"] },
      },
      evaluate: async () => ({
        output: { urgent: { probability: 0.9 } },
        usage: { inputTokens: 7, outputTokens: 3 },
      }),
    }
    const step = defineWorkflowStep("assess")
      .input({ text: "string" })
      .output(decisionOutput(questions))
      .run(
        async ({ sixb, input }) =>
          (await sixb.models.decision.evaluate({ model, input, questions })).output
      )
    const verify = defineWorkflowStep("verify-assessment")
      .input(decisionOutput(questions))
      .output({ checked: "boolean" })
      .run(({ input }) => {
        expect(input.urgent.probability).toBe(0.9)
        return { checked: true }
      })
    const workflow = defineWorkflow("decision-workflow")
      .input({ text: "string" })
      .then(step)
      .then(verify)
    const host = createSixb({ workflows: [workflow] })
    const worker = new WorkflowWorker(host)
    await worker.start()
    try {
      await requestWorkflowRun(host, workflow, "decision-run", { text: "Equipment stopped" })
      const run = await waitFor(
        () => host.storage.workflowRuns!.getById({ projectId: host.id, id: "decision-run" }),
        (value) => value?.status === "succeeded" || value?.status === "failed"
      )
      expect(run?.status).toBe("succeeded")
      expect(
        await host.storage.aiUsage!.getLatestForExecution({
          projectId: host.id,
          executionId: run!.executionId,
        })
      ).toMatchObject({ attempt: 1, usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } })
    } finally {
      await worker.stop()
    }
  })

  test("defaults to one concurrent job and accepts an explicit limit", () => {
    const workflow = defineWorkflow("concurrency-options")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })

    expect(new WorkflowWorker(sixb).concurrency).toBe(1)
    expect(new WorkflowWorker(sixb, { concurrency: 3 }).concurrency).toBe(3)
  })

  test("requires registered workflows and workflow storage", () => {
    expect(() => new WorkflowWorker(createSixb({}))).toThrow("No workflow definitions")

    const workflow = defineWorkflow("reconcile-transaction")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    const storageWithoutWorkflowRuns = { ...sixb.storage, workflowRuns: undefined }
    const withoutWorkflowRuns = new Proxy(sixb, {
      get(target, property, receiver) {
        return property === "storage"
          ? storageWithoutWorkflowRuns
          : Reflect.get(target, property, receiver)
      },
    })

    expect(() => new WorkflowWorker(withoutWorkflowRuns)).toThrow("storage.workflowRuns")
  })

  test("does not retry deterministic coded delivery failures", async () => {
    const workflow = defineWorkflow("deterministic-delivery-failure")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    const worker = new InspectableWorkflowWorker(sixb)
    const now = new Date().toISOString()
    const claimed: ClaimedQueueJob<WorkflowQueueJob> = {
      leaseId: "workflow-lease-1",
      claimedAt: now,
      leaseExpiresAt: now,
      job: {
        id: "workflow-job-1",
        projectId: sixb.id,
        createdAt: now,
        availableAt: now,
        attempt: 1,
        type: "workflow.run.resume.requested",
        payload: {
          runId: "workflow-run-1",
          nodeRunId: "workflow-run-1:node:0",
        },
      },
    }

    await expect(
      worker.decideExecutionError(
        claimed,
        createSixbError(
          "internal.unexpected",
          "[SixbWorkflowWorker] Durable resume identity is invalid."
        )
      )
    ).resolves.toEqual({ kind: "fail" })
    await requestWorkflowRun(sixb, workflow, "workflow-run-1", {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })
    await expect(
      worker.decideExecutionError(claimed, new Error("storage unavailable"))
    ).resolves.toMatchObject({ kind: "retry", availableAt: expect.any(String) })
  })

  // Before the fix any delivery that hit a coded error failed the run with the token it read: a
  // stale one ended a run another delivery was running. Reproduce by dropping `holds` from
  // `onExecutionError` in worker.ts.
  test("leaves a run another delivery holds when a stale one hits a coded error", async () => {
    const workflow = defineWorkflow("stale-coded-error")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    const worker = new InspectableWorkflowWorker(sixb)
    const runId = "workflow-run-held-elsewhere"
    await requestWorkflowRun(sixb, workflow, runId, {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })
    await claimTestRun(sixb.storage.workflowRuns!, {
      projectId: sixb.id,
      id: runId,
      token: "the-live-delivery",
    })

    const stale = { ...resumeDelivery(sixb.id, runId, 1) }
    const decision = await worker.decideExecutionError(
      { ...stale, job: { ...stale.job, type: "workflow.run.requested", payload: { runId } } },
      createSixbError("internal.unexpected", "[Test] A stale delivery's own failure.")
    )

    expect(decision).toEqual({ kind: "fail" })
    expect(
      await sixb.storage.workflowRuns!.getById({ projectId: sixb.id, id: runId })
    ).toMatchObject({ status: "running", execution: { token: "the-live-delivery" } })
  })

  // Before the fix the last failed try ended the wait the job named, which an older job names
  // wrongly, and so ended nothing: reproduce by passing `payload.nodeRunId` alone from
  // `retryResume` in worker.ts, and the run below still waits.
  test("ends a run whose resume keeps failing at the node the run waits on", async () => {
    const workflow = defineWorkflow("resume-keeps-failing")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
      .then(resolveInvoice, ({ input }) => ({ transaction: input.transaction }))
    const sixb = createSixb({ workflows: [workflow] })
    const worker = new InspectableWorkflowWorker(sixb)
    workers.push(worker)
    const runs = sixb.storage.workflowRuns!
    const runId = "workflow-run-resume-keeps-failing"
    await requestWorkflowRun(sixb, workflow, runId, {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })
    await worker.start()
    await waitFor(
      () => runs.getById({ projectId: sixb.id, id: runId }),
      (run) => run?.status === "waiting"
    )
    await worker.stop()
    await runs.wake({ projectId: sixb.id, id: runId, nodeRunId: `${runId}:node:1` })

    // The last of its tries, under a job older than the run's park.
    const last = resumeDelivery(sixb.id, runId, 5)
    const decision = await worker.decideExecutionError(
      {
        ...last,
        job: {
          ...last.job,
          type: "workflow.run.resume.requested",
          payload: { runId, nodeRunId: `${runId}:node:0` },
        },
      },
      new Error("[Test] Storage is unavailable.")
    )

    expect(decision).toMatchObject({ kind: "fail" })
    expect(await runs.getById({ projectId: sixb.id, id: runId })).toMatchObject({
      status: "failed",
      error: { details: { nodeRunId: `${runId}:node:1` } },
    })
  })

  // Before the fix an early delivery went back through the queue's retry, spending a try: four of
  // them and one storage blip failed a healthy run. Reproduce by making the early branch of
  // `resumeDelivery` in worker.ts throw, and the job below is not a fresh one.
  test("completes an early delivery and leaves a fresh job at the run's wake time", async () => {
    const workflow = defineWorkflow("early-resume")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
      .then(resolveInvoice, ({ input }) => ({ transaction: input.transaction }))
    const sixb = createSixb({ workflows: [workflow] })
    const worker = new InspectableWorkflowWorker(sixb)
    workers.push(worker)
    const runs = sixb.storage.workflowRuns!
    const runId = "workflow-run-early"
    await requestWorkflowRun(sixb, workflow, runId, {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })
    await worker.start()
    await waitFor(
      () => runs.getById({ projectId: sixb.id, id: runId }),
      (run) => run?.status === "waiting"
    )
    await worker.stop()

    jest.useFakeTimers()
    try {
      const wakeAt = new Date(Date.now() + 3_600_000)
      await runs.wake({ projectId: sixb.id, id: runId, nodeRunId: `${runId}:node:1`, wakeAt })

      const delivery = await worker.claimDelivery(resumeDelivery(sixb.id, runId, 4))
      const early = await sixb.queues.workflows.claim({ projectId: sixb.id, workerId: "test" })
      jest.advanceTimersByTime(3_600_001)
      const [due] = await sixb.queues.workflows.claim({ projectId: sixb.id, workerId: "test" })

      expect(delivery.outcome).toBe("settled")
      expect(early).toEqual([])
      expect(due?.job).toMatchObject({ id: `${runId}:resume`, attempt: 1 })
    } finally {
      jest.useRealTimers()
    }
  })

  // Drop the wake time check from `resumeDelivery` to watch the sleeping run resume an hour early.
  test("completes an early delivery of a sleeping run, which its job at the wake time resumes", async () => {
    const workflow = defineWorkflow("follow-up")
      .input({ transaction: ref(Transaction) })
      .sleep(60 * 60_000)
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    const worker = new InspectableWorkflowWorker(sixb)
    workers.push(worker)
    const runs = sixb.storage.workflowRuns!
    const runId = "workflow-run-sleeping"
    await requestWorkflowRun(sixb, workflow, runId, {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })
    await worker.start()
    const parked = await waitFor(
      () => runs.getById({ projectId: sixb.id, id: runId }),
      (run) => run?.status === "waiting"
    )
    await worker.stop()

    jest.useFakeTimers()
    try {
      const delivery = await worker.claimDelivery(resumeDelivery(sixb.id, runId, 1))
      const early = await sixb.queues.workflows.claim({ projectId: sixb.id, workerId: "test" })
      jest.advanceTimersByTime(60 * 60_000 + 1)
      const [due] = await sixb.queues.workflows.claim({ projectId: sixb.id, workerId: "test" })

      expect(parked?.wait).toMatchObject({ reason: "sleep", nodeRunId: `${runId}:node:0` })
      expect(delivery.outcome).toBe("settled")
      expect(early).toEqual([])
      expect(due?.job).toMatchObject({
        id: `${runId}:resume`,
        attempt: 1,
        availableAt: parked?.wait?.wakeAt?.toISOString(),
      })
      expect(await runs.getById({ projectId: sixb.id, id: runId })).toMatchObject({
        status: "waiting",
      })
    } finally {
      jest.useRealTimers()
    }
  })

  // Before the fix a run a newer version parked read as parked by an older one, resumed at once
  // and failed: reproduce by dropping the `isKnownWaitReason` check from `resumeDelivery`, and the
  // delivery is deferred to a resume instead of settled.
  test("leaves a run waiting for a reason this version does not know to the version that does", async () => {
    const workflow = defineWorkflow("newer-wait")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
      .then(resolveInvoice, ({ input }) => ({ transaction: input.transaction }))
    const sixb = createSixb({ workflows: [workflow] })
    const worker = new InspectableWorkflowWorker(sixb)
    workers.push(worker)
    const runs = sixb.storage.workflowRuns!
    const runId = "workflow-run-newer-wait"
    await requestWorkflowRun(sixb, workflow, runId, {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })
    await worker.start()
    await waitFor(
      () => runs.getById({ projectId: sixb.id, id: runId }),
      (run) => run?.status === "waiting"
    )
    await worker.stop()

    // As a newer version would leave it: waiting on child runs, due now.
    const parked = await runs.getById({ projectId: sixb.id, id: runId })
    const memory = runs as unknown as { runs: Map<string, typeof parked> }
    memory.runs.set(`${sixb.id}:${runId}`, {
      ...parked!,
      wait: { reason: "children", nodeRunId: `${runId}:node:1`, wakeAt: new Date(0) },
    })

    const delivery = await worker.claimDelivery(resumeDelivery(sixb.id, runId, 3))

    // Left to the runs pass, which asks again with a fresh job each round: no try is spent here.
    expect(delivery.outcome).toBe("settled")
    expect(await sixb.queues.workflows.claim({ projectId: sixb.id, workerId: "test" })).toEqual([])
    expect(await runs.getById({ projectId: sixb.id, id: runId })).toMatchObject({
      status: "waiting",
    })
  })

  test("streams a run-scoped log line to the broker", async () => {
    const loggedStep = defineWorkflowStep("log-step")
      .input({ transaction: ref(Transaction) })
      .output({ invoice: ref(Invoice) })
      .run(({ input, logger }) => {
        logger.info("Reviewing transaction", { txn: input.transaction.primaryId })
        return { invoice: { objectTypeId: "Invoice", primaryId: "inv_1" } }
      })
    const workflow = defineWorkflow("logged-workflow")
      .input({ transaction: ref(Transaction) })
      .then(loggedStep)
    const sixb = createSixb({ workflows: [workflow] })
    await requestWorkflowRun(sixb, workflow, "wfrun_log", {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })

    const worker = new WorkflowWorker(sixb)
    workers.push(worker)
    await worker.start()

    await waitFor(
      () => sixb.storage.workflowRuns!.getById({ projectId: sixb.id, id: "wfrun_log" }),
      (value) => value?.status === "succeeded"
    )

    const { records } = await sixb.broker.read({
      projectId: sixb.id,
      streamId: LOGS_STREAM.id,
      names: ["workflow.info"],
    })
    const line = records.find(
      (record) => (record.payload as { message?: string }).message === "Reviewing transaction"
    )
    expect(line?.key).toBe("workflow:wfrun_log")
    const payload = line?.payload as {
      level: string
      fields?: { txn?: string }
      context?: { run?: { kind?: string; id?: string }; stepId?: string }
    }
    expect(payload.level).toBe("info")
    expect(payload.fields?.txn).toBe("txn_1")
    expect(payload.context?.stepId).toBe("log-step")
    expect(payload.context?.run).toEqual({ kind: "workflow", id: "wfrun_log" })
  })

  test("processes queued workflow jobs and emits workflow lifecycle events", async () => {
    const workflow = defineWorkflow("reconcile-transaction")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    await requestWorkflowRun(sixb, workflow, "wfrun_worker_success", {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })

    const worker = new WorkflowWorker(sixb)
    workers.push(worker)
    await worker.start()

    const run = await waitFor(
      () =>
        sixb.storage.workflowRuns!.getById({
          projectId: sixb.id,
          id: "wfrun_worker_success",
        }),
      (value) => value?.status === "succeeded"
    )
    expect(run?.workflowId).toBe(workflow.id)

    const events = await waitFor(
      () =>
        sixb.events.read({
          types: [
            "workflow.run.started",
            "workflow.run.node.started",
            "workflow.run.node.finished",
            "workflow.run.finished",
          ],
        }),
      (value) => value.length === 4
    )
    expect(events.map((event) => event.type)).toEqual([
      "workflow.run.started",
      "workflow.run.node.started",
      "workflow.run.node.finished",
      "workflow.run.finished",
    ])
    expect(events[1]?.payload).toMatchObject({
      workflowId: workflow.id,
      runId: "wfrun_worker_success",
      nodeRunId: "wfrun_worker_success:node:0",
      nodeIndex: 0,
      totalNodes: 1,
      nodeType: "step",
      nodeId: "find-best-invoice",
      nodeKey: "findBestInvoice",
    })
    expect(events[2]?.payload).toMatchObject({
      workflowId: workflow.id,
      runId: "wfrun_worker_success",
      nodeRunId: "wfrun_worker_success:node:0",
      status: "succeeded",
    })
    expect(events[3]?.payload).toMatchObject({
      workflowId: workflow.id,
      runId: "wfrun_worker_success",
      status: "succeeded",
      finishedAt: expect.any(String),
    })

    const claimed = await sixb.queues.workflows.claim({
      projectId: sixb.id,
      workerId: "observer",
    })
    expect(claimed).toHaveLength(0)
  })

  test("loads workflow input from the persisted run referenced by the queue job", async () => {
    const echoTransaction = defineWorkflowStep("echo-transaction")
      .input({ transaction: ref(Transaction) })
      .output({ transaction: ref(Transaction) })
      .run(({ input }) => input)
    const workflow = defineWorkflow("persisted-workflow-input")
      .input({ transaction: ref(Transaction) })
      .then(echoTransaction)
    const sixb = createSixb({ workflows: [workflow] })
    const runId = "wfrun_persisted_input"
    await requestWorkflowRun(sixb, workflow, runId, {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_persisted" },
    })

    const [original] = await sixb.queues.workflows.claim({
      projectId: sixb.id,
      workerId: "discard-original",
    })
    if (!original) throw new Error("Expected the original workflow delivery.")
    await sixb.queues.workflows.complete({
      projectId: sixb.id,
      jobId: original.job.id,
      leaseId: original.leaseId,
    })
    await sixb.queues.workflows.enqueue({
      projectId: sixb.id,
      jobs: [
        {
          type: "workflow.run.requested",
          payload: { runId },
        },
      ],
    })

    const worker = new WorkflowWorker(sixb)
    workers.push(worker)
    await worker.start()

    const run = await waitFor(
      () => sixb.storage.workflowRuns!.getById({ projectId: sixb.id, id: runId }),
      (value) => value?.status === "succeeded"
    )
    expect(run?.output).toEqual({
      transaction: { objectTypeId: "Transaction", primaryId: "txn_persisted" },
    })
  })

  test("reports a terminal failed workflow once with the original error", async () => {
    const reports: Array<{ error: Error; context: SixbErrorContext }> = []
    const workflow = defineWorkflow("failing-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(failingStep)
    const sixb = createSixb({
      workflows: [workflow],
      onError: (error, context) => {
        reports.push({ error, context })
      },
    })
    await requestWorkflowRun(sixb, workflow, "wfrun_worker_failed", {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })
    // The duplicate delivery below finds the run already failed and must not report it again.
    const settlements: string[] = []
    const fail = sixb.queues.workflows.fail.bind(sixb.queues.workflows)
    sixb.queues.workflows.fail = async (input) => {
      await fail(input)
      settlements.push("failed")
    }
    const complete = sixb.queues.workflows.complete.bind(sixb.queues.workflows)
    sixb.queues.workflows.complete = async (input) => {
      const result = await complete(input)
      settlements.push("completed")
      return result
    }
    await sixb.queues.workflows.enqueue({
      projectId: sixb.id,
      jobs: [
        {
          type: "workflow.run.requested",
          payload: { runId: "wfrun_worker_failed" },
        },
      ],
    })

    const worker = new InspectableWorkflowWorker(sixb)
    workers.push(worker)
    await worker.start()

    const run = await waitFor(
      () =>
        sixb.storage.workflowRuns!.getById({
          projectId: sixb.id,
          id: "wfrun_worker_failed",
        }),
      (value) => value?.status === "failed"
    )
    expect(run?.error).toMatchObject({
      code: "workflow.node_failed",
      message: "Workflow node execution failed.",
      retryable: false,
      details: {
        workflowId: workflow.id,
        workflowRunId: "wfrun_worker_failed",
        nodeId: "explode",
        nodeRunId: "wfrun_worker_failed:node:0",
        stepId: "explode",
      },
    })

    const reported = await waitFor(
      async () => reports,
      (value) => value.length === 1
    )
    expect(reported[0]?.error).toBe(workflowExplosion)
    expect(reported[0]?.context).toMatchObject({
      type: "run.failed",
      notificationId: `project:${sixb.id}:run:workflow:wfrun_worker_failed:failed:${run?.error?.at}`,
      projectId: sixb.id,
      attempt: 1,
      runKind: "workflow",
      run: {
        runId: "wfrun_worker_failed",
        workflowId: workflow.id,
      },
      failure: run?.error,
    })
    expect(reported[0]?.context.occurredAt).toBe(run?.error?.at ?? "")

    const settledAt = new Date().toISOString()
    await expect(
      worker.decideExecutionError(
        {
          leaseId: "workflow-failed-lease",
          claimedAt: settledAt,
          leaseExpiresAt: settledAt,
          job: {
            id: "workflow-failed-job",
            projectId: sixb.id,
            createdAt: settledAt,
            availableAt: settledAt,
            attempt: 1,
            type: "workflow.run.requested",
            payload: { runId: "wfrun_worker_failed" },
          },
        },
        workflowExplosion
      )
    ).resolves.toEqual({ kind: "fail", failure: run?.error })

    const events = await waitFor(
      () =>
        sixb.events.read({
          types: [
            "workflow.run.started",
            "workflow.run.node.started",
            "workflow.run.node.finished",
            "workflow.run.finished",
          ],
        }),
      (value) => value.length === 4
    )
    expect(events.map((event) => event.type)).toEqual([
      "workflow.run.started",
      "workflow.run.node.started",
      "workflow.run.node.finished",
      "workflow.run.finished",
    ])
    expect(events[2]?.payload).toMatchObject({
      workflowId: workflow.id,
      runId: "wfrun_worker_failed",
      nodeRunId: "wfrun_worker_failed:node:0",
      status: "failed",
      error: {
        code: "workflow.node_failed",
        message: "Workflow node execution failed.",
        retryable: false,
        at: expect.any(String),
        details: {
          workflowId: workflow.id,
          workflowRunId: "wfrun_worker_failed",
          nodeId: "explode",
          nodeRunId: "wfrun_worker_failed:node:0",
          stepId: "explode",
        },
      },
    })
    expect(events[3]?.payload).toMatchObject({
      workflowId: workflow.id,
      runId: "wfrun_worker_failed",
      status: "failed",
      finishedAt: expect.any(String),
      error: {
        code: "workflow.node_failed",
        message: "Workflow node execution failed.",
        retryable: false,
        at: expect.any(String),
        details: {
          workflowId: workflow.id,
          workflowRunId: "wfrun_worker_failed",
          nodeId: "explode",
          nodeRunId: "wfrun_worker_failed:node:0",
          stepId: "explode",
        },
      },
    })

    await waitFor(
      async () => settlements,
      (value) => value.length === 2
    )
    await flushSixbErrors(sixb)
    expect(settlements).toEqual(["failed", "completed"])
    expect(reports).toHaveLength(1)

    const claimed = await sixb.queues.workflows.claim({
      projectId: sixb.id,
      workerId: "observer",
    })
    expect(claimed).toHaveLength(0)
  })

  test("reports a queued run that fails before workflow start", async () => {
    const reports: Array<{ error: Error; context: SixbErrorContext }> = []
    const workflow = defineWorkflow("queued-invalid-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
    const sixb = createSixb({
      workflows: [workflow],
      onError: (error, context) => {
        reports.push({ error, context })
      },
    })

    const executionId = await createTestWorkflowExecution(sixb.storage.executions, {
      projectId: sixb.id,
      workflowId: workflow.id,
      runId: "wfrun_queued_invalid",
    })
    await sixb.storage.workflowRuns!.queue({
      projectId: sixb.id,
      id: "wfrun_queued_invalid",
      executionId,
      workflowId: workflow.id,
      input: {},
    })
    await sixb.queues.workflows.enqueue({
      projectId: sixb.id,
      jobs: [
        {
          type: "workflow.run.requested",
          payload: { runId: "wfrun_queued_invalid" },
        },
      ],
    })

    const worker = new WorkflowWorker(sixb)
    workers.push(worker)
    await worker.start()

    const run = await waitFor(
      () =>
        sixb.storage.workflowRuns!.getById({
          projectId: sixb.id,
          id: "wfrun_queued_invalid",
        }),
      (value) => value?.status === "failed"
    )
    const reported = await waitFor(
      async () => reports,
      (value) => value.length === 1
    )

    expect(reported[0]?.error.message).toContain("Missing required field")
    expect(reported[0]?.context).toMatchObject({
      type: "run.failed",
      notificationId: `project:${sixb.id}:run:workflow:wfrun_queued_invalid:failed:${run?.error?.at}`,
      attempt: 1,
      runKind: "workflow",
      run: {
        runId: "wfrun_queued_invalid",
        workflowId: workflow.id,
      },
      failure: run?.error,
    })
    expect(reported[0]?.context.occurredAt).toBe(run?.error?.at ?? "")
  })

  test("reports a resumed workflow only when it transitions to failed", async () => {
    const resumeError = new Error("resumed workflow exploded")
    const failAfterResume = defineWorkflowStep("fail-after-resume", { retry: { attempts: 1 } })
      .input({ invoice: ref(Invoice) })
      .output({ invoice: ref(Invoice) })
      .run(() => {
        throw resumeError
      })
    const workflow = defineWorkflow("failing-resumed-workflow")
      .input({ transaction: ref(Transaction) })
      .then(resolveInvoice)
      .then(failAfterResume)
    const reports: Array<{ error: Error; context: SixbErrorContext }> = []
    const sixb = createSixb({
      workflows: [workflow],
      onError: (error, context) => {
        reports.push({ error, context })
      },
    })

    await requestWorkflowRun(sixb, workflow, "wfrun_worker_resume_failed", {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })

    const worker = new WorkflowWorker(sixb)
    workers.push(worker)
    await worker.start()

    await waitFor(
      () =>
        sixb.storage.workflowRuns!.getById({
          projectId: sixb.id,
          id: "wfrun_worker_resume_failed",
        }),
      (value) => value?.status === "waiting"
    )
    const agentNodeRunId = "wfrun_worker_resume_failed:node:0"
    const runs = sixb.storage.workflowRuns!
    await runs.agentNodes.start({
      projectId: sixb.id,
      nodeRunId: agentNodeRunId,
      execution: { token: "agent_execution_1", queueLeaseExpiresAt: new Date(Date.now() + 60_000) },
    })
    await runs.agentNodes.finish({
      projectId: sixb.id,
      nodeRunId: agentNodeRunId,
      executionToken: "agent_execution_1",
      status: "succeeded",
    })
    await runs.nodes.finish({
      projectId: sixb.id,
      id: agentNodeRunId,
      status: "succeeded",
      output: { invoice: { objectTypeId: "Invoice", primaryId: "inv_resolved" } },
    })
    const due = await sixb.storage.workflowRuns!.wake({
      projectId: sixb.id,
      id: "wfrun_worker_resume_failed",
      nodeRunId: agentNodeRunId,
    })
    await enqueueWorkflowResume(sixb.queues.workflows, { projectId: sixb.id, run: due!.run })

    const run = await waitFor(
      () =>
        sixb.storage.workflowRuns!.getById({
          projectId: sixb.id,
          id: "wfrun_worker_resume_failed",
        }),
      (value) => value?.status === "failed"
    )
    const reported = await waitFor(
      async () => reports,
      (value) => value.length === 1
    )

    expect(run?.error).toMatchObject({
      code: "workflow.node_failed",
      message: "Workflow node execution failed.",
      retryable: false,
      details: {
        workflowId: workflow.id,
        workflowRunId: "wfrun_worker_resume_failed",
        nodeId: "fail-after-resume",
        nodeRunId: "wfrun_worker_resume_failed:node:1",
        stepId: "fail-after-resume",
      },
    })
    expect(reported[0]?.error).toBe(resumeError)
    expect(reported[0]?.context).toMatchObject({
      attempt: 1,
      runKind: "workflow",
      run: {
        runId: "wfrun_worker_resume_failed",
        workflowId: workflow.id,
      },
      failure: run?.error,
    })
  })

  test("keeps the run recoverable without reporting a failure on worker shutdown", async () => {
    const reports: Array<{ error: Error; context: SixbErrorContext }> = []
    const workflow = defineWorkflow("cancel-workflow").input({}).then(gatedStep)
    const sixb = createSixb({
      workflows: [workflow],
      onError: (error, context) => {
        reports.push({ error, context })
      },
    })
    await requestWorkflowRun(sixb, workflow, "wfrun_worker_cancelled", {})
    const readRun = () =>
      sixb.storage.workflowRuns!.getById({ projectId: sixb.id, id: "wfrun_worker_cancelled" })
    const readEvents = () =>
      sixb.events.read({
        types: [
          "workflow.run.started",
          "workflow.run.node.started",
          "workflow.run.node.finished",
          "workflow.run.finished",
        ],
      })

    jest.useFakeTimers()
    try {
      const worker = new WorkflowWorker(sixb)
      workers.push(worker)
      await worker.start()
      await waitFor(
        async () => gatedStepReleases.length,
        (started) => started === 1
      )

      // The step ignores cancellation; it returns only after shutdown has begun.
      const stopping = worker.stop()
      gatedStepReleases[0]?.()
      await stopping

      expect((await readRun())?.status).toBe("running")
      expect((await readEvents()).map((event) => event.type)).toEqual([
        "workflow.run.started",
        "workflow.run.node.started",
      ])

      // Shutdown releases the delivery for redelivery after the worker's one-second backoff.
      jest.advanceTimersByTime(1_000)
      const replacement = new WorkflowWorker(sixb)
      workers.push(replacement)
      await replacement.start()
      await waitFor(
        async () => gatedStepReleases.length,
        (started) => started === 2
      )
      gatedStepReleases[1]?.()
      const recovered = await waitFor(readRun, (value) => value?.status === "succeeded")

      // A worker that was stopped hands its attempt back.
      expect(recovered).toMatchObject({ status: "succeeded", attempt: 1 })
      await flushSixbErrors(sixb)
      expect(reports).toHaveLength(0)

      const events = await readEvents()
      expect(events.map((event) => event.type)).toEqual([
        "workflow.run.started",
        "workflow.run.node.started",
        "workflow.run.node.finished",
        "workflow.run.finished",
      ])
      expect(events[2]?.payload).toMatchObject({
        workflowId: workflow.id,
        runId: "wfrun_worker_cancelled",
        nodeRunId: "wfrun_worker_cancelled:node:0",
        status: "succeeded",
      })
      expect(events[3]?.payload).toMatchObject({
        workflowId: workflow.id,
        runId: "wfrun_worker_cancelled",
        status: "succeeded",
        finishedAt: expect.any(String),
      })
    } finally {
      jest.useRealTimers()
    }
  })
})
