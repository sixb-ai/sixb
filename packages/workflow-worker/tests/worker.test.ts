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
import type { HeldRun } from "@sixb/core/internal/workers"
import { hashWorkflowShape, workflowShape } from "@sixb/core/internal/workflows"
import { type DecisionModel, decisionOutput, type LanguageModel, question } from "@sixb/core/models"
import type { WorkflowRunRecord } from "@sixb/core/storage"
import {
  claimTestWorkflowRun,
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

/** A worker whose execution of one claimed run the test drives. */
class InspectableWorkflowWorker extends WorkflowWorker {
  /** One execution of a run this claim holds, as the worker's loop would start it. */
  execute(held: HeldRun<WorkflowRunRecord>) {
    return this.executeRun(held, new AbortController().signal)
  }
}

/** Make the worker's next execution of a run throw `error` before it does anything. */
function failExecutionWith(worker: InspectableWorkflowWorker, error: Error): void {
  Object.assign(worker, {
    runHeld: async () => {
      throw error
    },
  })
}

/** A claim as the worker makes it: of the workflows given, by the hash of their shape. */
function claimNextRun(sixb: SixbHost, workflows: readonly WorkflowDefinition[]) {
  return sixb.storage.workflowRuns!.claimNext({
    projectId: sixb.id,
    definitionHashes: new Map(
      workflows.map((workflow) => [workflow.id, hashWorkflowShape(workflowShape(workflow))])
    ),
  })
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

  // Reproduce: drop the `isSixbError(error) && !error.retryable` branch from `executeRun` in
  // worker.ts. The coded failure is then handed back, to fail the same way at every claim.
  test("ends a run at a coded failure, and hands back one any other error stops", async () => {
    const workflow = defineWorkflow("deterministic-failure")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    const runs = sixb.storage.workflowRuns!
    const worker = new InspectableWorkflowWorker(sixb)
    // "blip" is requested first, and its id sorts first too: the first claim takes it.
    for (const runId of ["workflow-run-blip", "workflow-run-coded"]) {
      await requestWorkflowRun(sixb, workflow, runId, {
        transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
      })
    }

    const blip = await claimTestWorkflowRun(runs, { projectId: sixb.id, id: "workflow-run-blip" })
    failExecutionWith(worker, new Error("storage unavailable"))
    const thrown = await worker.execute(blip).catch((error: unknown) => error)

    const coded = await claimTestWorkflowRun(runs, { projectId: sixb.id, id: "workflow-run-coded" })
    failExecutionWith(
      worker,
      createSixbError(
        "internal.unexpected",
        "[SixbWorkflowWorker] Durable resume identity is invalid."
      )
    )
    await worker.execute(coded)

    expect(await runs.getById({ projectId: sixb.id, id: "workflow-run-coded" })).toMatchObject({
      status: "failed",
      error: { code: "internal.unexpected" },
    })
    expect(thrown).toMatchObject({ message: "storage unavailable" })
    expect(await runs.getById({ projectId: sixb.id, id: "workflow-run-blip" })).toMatchObject({
      status: "running",
      execution: { token: blip.execution.token },
    })
  })

  // Reproduce: drop the token check from the coded branch of `executeRun` in worker.ts, and the
  // stale claim ends a run another claim is running.
  test("leaves a run another claim holds when a stale one hits a coded error", async () => {
    const workflow = defineWorkflow("stale-coded-error")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    const worker = new InspectableWorkflowWorker(sixb)
    const runId = "workflow-run-held-elsewhere"
    await requestWorkflowRun(sixb, workflow, runId, {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })
    const live = await claimTestWorkflowRun(sixb.storage.workflowRuns!, {
      projectId: sixb.id,
      id: runId,
    })

    failExecutionWith(
      worker,
      createSixbError("internal.unexpected", "[Test] A stale claim's failure.")
    )
    const thrown = await worker
      .execute({ ...live, execution: testRunExecution(runId, "a-lapsed-claim") })
      .catch((error: unknown) => error)

    expect(thrown).toMatchObject({ code: "internal.unexpected" })
    expect(
      await sixb.storage.workflowRuns!.getById({ projectId: sixb.id, id: runId })
    ).toMatchObject({ status: "running", execution: { token: live.execution.token } })
  })

  // Reproduce: drop the waiting branch from `giveUp` in worker.ts, and the run below is not
  // failed at the node it waits on.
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

    // Claimed as it waits, with its attempts spent on resumes that kept failing.
    const taken = await claimNextRun(sixb, [workflow])
    if (!taken?.run.execution) throw new Error("[Test] Expected the due run to be claimed.")
    await worker.execute({
      ...taken,
      execution: taken.run.execution,
      givenUp: new Error("[Test] Storage is unavailable."),
    })

    expect(await runs.getById({ projectId: sixb.id, id: runId })).toMatchObject({
      status: "failed",
      error: { details: { nodeRunId: `${runId}:node:1` } },
    })
  })

  // Before the fix a run a newer version parked read as parked by an older one, resumed at once
  // and failed: reproduce by dropping the `isKnownWaitReason` check from `workflowRunReadyAt`, and
  // the claim takes the run.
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

    // As a newer version would leave it: waiting for an event, due now.
    const parked = await runs.getById({ projectId: sixb.id, id: runId })
    const memory = runs as unknown as { runs: Map<string, typeof parked> }
    memory.runs.set(`${sixb.id}:${runId}`, {
      ...parked!,
      wait: { reason: "event", nodeRunId: `${runId}:node:1`, wakeAt: new Date(0) },
    })

    // Due, but left to a worker of the version that knows the reason: no try is spent here.
    expect(await claimNextRun(sixb, [workflow])).toBeNull()
    expect(await runs.getById({ projectId: sixb.id, id: runId })).toMatchObject({
      status: "waiting",
      attempt: 1,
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

    expect(await claimNextRun(sixb, [workflow])).toBeNull()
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
    const worker = new WorkflowWorker(sixb)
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

    await worker.stop()
    await flushSixbErrors(sixb)
    expect(reports).toHaveLength(1)
    expect(await claimNextRun(sixb, [workflow])).toBeNull()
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
    const agentToken = (await runs.agentNodes.claimNext({ projectId: sixb.id }))?.run.execution
      ?.token
    if (!agentToken) throw new Error("[Test] Expected the agent node to be claimed.")
    await runs.agentNodes.finish({
      projectId: sixb.id,
      nodeRunId: agentNodeRunId,
      executionToken: agentToken,
      status: "succeeded",
    })
    await runs.nodes.finish({
      projectId: sixb.id,
      id: agentNodeRunId,
      status: "succeeded",
      output: { invoice: { objectTypeId: "Invoice", primaryId: "inv_resolved" } },
    })
    await sixb.storage.workflowRuns!.wake({
      projectId: sixb.id,
      id: "wfrun_worker_resume_failed",
      nodeRunId: agentNodeRunId,
    })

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

      // Shutdown hands the run back at no cost and with no delay: the next claim takes it.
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
