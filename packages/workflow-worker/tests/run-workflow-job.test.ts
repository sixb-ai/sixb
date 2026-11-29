import { describe, expect, test } from "bun:test"
import type { JsonValue } from "@sixb/core"
import {
  type ActionDefinition,
  defineAction,
  defineAgentStep,
  defineGroup,
  defineIntervention,
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  type GroupDefinition,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryQueues,
  InMemoryStorage,
  param,
  prop,
  ref,
  SixbHost,
  type WorkflowDefinition,
  WorkflowValidationError,
} from "@sixb/core"
import { drainActionRuns } from "@sixb/core/internal/actions"
import { agentServiceAccountId } from "@sixb/core/internal/agents"
import { bindDurablePrimitiveExecution } from "@sixb/core/internal/primitive-execution"
import { RunOwnedElsewhereError } from "@sixb/core/internal/workers"
import { snapshotWorkflowInput, workflowAgentStepActorId } from "@sixb/core/internal/workflows"
import type { LanguageModel } from "@sixb/core/models"
import type {
  ActionRunRecord,
  QueueWorkflowRunInput,
  Storage,
  WorkflowRunStorage,
} from "@sixb/core/storage"
import {
  claimTestRun,
  createTestSixb,
  createTestWorkflowExecution,
  startTestRun,
  testRunExecution,
} from "@sixb/core/testing"
import { EventsRuntimeWorkflowRunObserver } from "../src/events"
import {
  runWorkflowJob as executeWorkflowJob,
  runWorkflowResumeJob as executeWorkflowResumeJob,
  failRunThatCannotResume,
} from "../src/run-workflow-job"
import type {
  RunWorkflowJobInput,
  RunWorkflowResumeJobInput,
  WorkflowRunObserver,
  WorkflowWorkerContext,
} from "../src/types"
import type { WorkflowWorkerHost } from "../src/worker"

const Transaction = defineObjectType({
  id: "Transaction",
  name: "Transaction",
  properties: [prop("id", "string", { required: true, primary: true })],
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

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const resolveInvoiceWithAgent = defineAgentStep("resolve-invoice-with-agent", {
  model: agentStepModel,
  instructions: "Resolve the best matching invoice.",
})
  .input({ transaction: ref(Transaction) })
  .output({ invoice: ref(Invoice), confidence: "double", reason: "string" })
  .prompt(({ input }) => `Resolve transaction '${input.transaction.primaryId}'.`)

const findBestInvoice = defineWorkflowStep("find-best-invoice")
  .input({
    transaction: ref(Transaction),
  })
  .output({
    transaction: ref(Transaction),
    invoice: ref(Invoice),
    confidence: "double",
  })
  .run(({ input }) => ({
    transaction: input.transaction,
    invoice: { objectTypeId: "Invoice", primaryId: "inv_1" },
    confidence: 0.98,
  }))

const reviewInvoiceMatch = defineWorkflowStep("review-invoice-match")
  .input({
    transaction: ref(Transaction),
    invoice: ref(Invoice),
    confidence: "double",
  })
  .output({
    invoice: ref(Invoice),
  })
  .run(({ input }) => ({
    invoice: input.invoice,
  }))

const prepareAttachInvoiceAction = defineWorkflowStep("prepare-attach-invoice-action")
  .input({
    transaction: ref(Transaction),
    invoice: ref(Invoice),
    confidence: "double",
  })
  .output({
    subject: ref(Transaction),
    invoice: ref(Invoice),
    confidence: "double",
  })
  .run(({ input }) => ({
    subject: input.transaction,
    invoice: input.invoice,
    confidence: input.confidence,
  }))

const prepareInvoice = defineWorkflowStep("prepare-invoice")
  .input({
    transaction: ref(Transaction),
  })
  .output({
    amount: "double",
    transaction: ref(Transaction),
    extraContext: "string",
  })
  .run(({ input }) => ({
    amount: 250,
    transaction: input.transaction,
    extraContext: "ignored-by-action-request",
  }))

const reviewBeforeAttach = defineIntervention("review-before-attach")
  .input({
    transaction: ref(Transaction),
    invoice: ref(Invoice),
    confidence: "double",
  })
  .response({
    invoice: ref(Invoice),
  })
  .defaults(({ input }) => ({
    invoice: input.invoice,
  }))

const attachReviewedInvoice = defineWorkflowStep("attach-reviewed-invoice")
  .input({
    invoice: ref(Invoice),
  })
  .output({
    invoice: ref(Invoice),
  })
  .run(({ input }) => ({
    invoice: input.invoice,
  }))

const failingStep = defineWorkflowStep("explode")
  .input({
    invoice: ref(Invoice),
  })
  .output({
    invoice: ref(Invoice),
  })
  .run(() => {
    throw new Error("step exploded")
  })

const invalidOutputStep = defineWorkflowStep("invalid-output")
  .input({
    transaction: ref(Transaction),
  })
  .output({
    invoice: ref(Invoice),
  })
  .run(() => ({
    invoice: { objectTypeId: "Transaction", primaryId: "txn_1" } as unknown as {
      objectTypeId: "Invoice"
      primaryId: string
    },
  }))

let actionHandlerCalls = 0
const attachInvoice = defineAction("attach-invoice")
  .on(Transaction)
  .params({
    invoice: param(ref(Invoice)),
  })
  .writeback(() => {
    actionHandlerCalls += 1
  })

const createInvoice = defineAction("create-invoice")
  .params({
    invoice: param(ref(Invoice)),
  })
  .writeback(() => {
    actionHandlerCalls += 1
  })

const createInvoiceFromTransaction = defineAction("create-invoice-from-transaction")
  .params({
    amount: param("double"),
    transaction: param(ref(Transaction)),
  })
  .writeback(() => {
    actionHandlerCalls += 1
  })

const attachInvoiceWithFailingNotice = defineAction("attach-invoice-with-failing-notice")
  .on(Transaction)
  .params({
    invoice: param(ref(Invoice)),
  })
  .edits(() => {})
  .effects(() => {
    throw new Error("notification failed")
  })

const attachInvoiceRejected = defineAction("attach-invoice-rejected")
  .on(Transaction)
  .params({
    invoice: param(ref(Invoice)),
  })
  .writeback(() => {
    throw Object.assign(new Error("attach failed"), { status: 429 })
  })

function createSixb(options: {
  readonly workflows?: readonly WorkflowDefinition[]
  readonly actions?: readonly ActionDefinition[]
  readonly groups?: readonly GroupDefinition[]
}) {
  return new SixbHost({
    id: "workflow-worker-tests",
    ontology: [Transaction, Invoice],
    broker: new InMemoryBroker(),
    storage: new InMemoryStorage(),
    lakeStorage: new InMemoryLakeStorage(),
    blobStorage: new InMemoryBlobStorage(),
    queues: new InMemoryQueues(),
    actions: options.actions ?? [],
    groups: options.groups ?? [],
    workflows: options.workflows ?? [],
  })
}

function requireWorkflowRunsStorage(input: {
  readonly storage: { readonly workflowRuns?: WorkflowRunStorage }
}): WorkflowRunStorage {
  const workflowRuns = input.storage.workflowRuns
  if (!workflowRuns) {
    throw new Error("Expected workflow run storage in test runtime.")
  }
  return workflowRuns
}

async function getActionRun(host: SixbHost, runId: string): Promise<ActionRunRecord> {
  const run = await host.storage.actionRuns?.getById({ projectId: host.id, id: runId })
  if (!run) throw new Error(`Expected Action run '${runId}' to be recorded.`)
  return run
}

function createRuntime(host: WorkflowWorkerHost): WorkflowWorkerContext {
  const workflowId = host.definitions.workflows.list()[0]?.id ?? "missing-workflow"
  // Direct handler tests use one explicit trusted execution. Queue-worker tests exercise the real
  // per-delivery workflow id and run id binding in WorkflowWorker.execute.
  const primitive = {
    kind: "workflow" as const,
    id: workflowId,
    runId: "direct-workflow-job-test",
  }
  const execution = bindDurablePrimitiveExecution(host, {
    execution: {
      id: "direct-workflow-execution-test",
      projectId: host.id,
      requesterGroupIds: [],
      executor: { type: "primitive", kind: primitive.kind, runId: primitive.runId },
      source: { type: "event", eventId: "direct-workflow-event-test" },
      correlationId: "direct-workflow-correlation-test",
      authorizationRef: { type: "trustedPrimitive", primitive },
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
    },
    primitive,
  })
  return Object.assign(
    {
      projectId: host.id,
      ontology: host.definitions.ontology,
      storage: host.storage,
      queues: host.queues,
      workflowRuns: requireWorkflowRunsStorage(host),
      logging: host.logging,
      sixb: execution.sixb,
    },
    { host }
  )
}

const transactionRef = { objectTypeId: "Transaction", primaryId: "txn_1" }
const invoiceRef = { objectTypeId: "Invoice", primaryId: "inv_1" }

/** What the submit route does: the answer and the wake in one transaction. */
async function submitAndWake(
  host: SixbHost,
  runId: string,
  nodeIndex: number,
  response: Readonly<Record<string, JsonValue>>
): Promise<void> {
  await host.storage.workflowInterventions!.submit({
    projectId: host.id,
    id: `${runId}:intervention:${nodeIndex}`,
    response,
  })
  await host.storage.workflowRuns!.wake({
    projectId: host.id,
    id: runId,
    nodeRunId: `${runId}:node:${nodeIndex}`,
  })
}

/** Storage whose transactions die as they finish `nodeRunId`, as a killed worker's would. */
function dyingAt(storage: Storage, nodeRunId: string): Storage {
  const transaction: Storage["transaction"] = (run, options) =>
    storage.transaction(
      (tx) =>
        run(
          new Proxy(tx, {
            get(target, property) {
              const value: unknown = Reflect.get(target, property)
              if (property !== "workflowRuns" || !target.workflowRuns) return value

              const runs = target.workflowRuns
              const finish: typeof runs.nodes.finish = async (input) => {
                if (input.id === nodeRunId) throw new Error("[Test] The worker died here.")
                return runs.nodes.finish(input)
              }
              const nodes = new Proxy(runs.nodes, {
                get: (store, name) => (name === "finish" ? finish : bound(store, name)),
              })
              return new Proxy(runs, {
                get: (store, name) => (name === "nodes" ? nodes : bound(store, name)),
              })
            },
          })
        ),
      options
    )

  return new Proxy(storage, {
    get: (target, property) => (property === "transaction" ? transaction : bound(target, property)),
  })
}

function bound(target: object, property: string | symbol): unknown {
  const value: unknown = Reflect.get(target, property)
  return typeof value === "function" ? value.bind(target) : value
}

async function waitUntil(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise<void>((resolve) => setImmediate(resolve))
}

async function queueWorkflowRunFixture(
  host: Pick<WorkflowWorkerContext, "storage">,
  input: Omit<QueueWorkflowRunInput, "executionId">
) {
  const executionId = await createTestWorkflowExecution(host.storage.executions, {
    projectId: input.projectId,
    workflowId: input.workflowId,
    runId: input.id,
  })
  return requireWorkflowRunsStorage(host).queue({ ...input, executionId })
}

type TestJobInput<TInput extends { readonly job: { readonly execution: unknown } }> = Omit<
  TInput,
  "job" | "claim"
> & {
  readonly job: Omit<TInput["job"], "execution"> & Partial<Pick<TInput["job"], "execution">>
}

/** A worker claims a run left running before it resumes it; a waiting one wakes by the job. */
async function runWorkflowResumeJob(input: TestJobInput<RunWorkflowResumeJobInput>) {
  const execution = input.job.execution ?? testRunExecution(input.job.id)
  const { workflowRuns, projectId } = input.runtime
  const run = await workflowRuns.getById({ projectId, id: input.job.id })
  if (run?.status === "running") {
    await workflowRuns.startOrReclaim({ projectId, id: input.job.id, execution })
  }

  return executeWorkflowResumeJob({ ...input, job: { ...input.job, execution } })
}

async function claimedWorkflowJob(input: TestJobInput<RunWorkflowJobInput>) {
  const execution = input.job.execution ?? testRunExecution(input.job.id)
  const claim = await claimTestRun(input.runtime.workflowRuns, {
    projectId: input.runtime.projectId,
    id: input.job.id,
    token: execution.token,
  })

  return executeWorkflowJob({ ...input, claim, job: { ...input.job, execution: claim.execution } })
}

async function runWorkflowJob(input: TestJobInput<RunWorkflowJobInput>) {
  let existing = await input.runtime.workflowRuns.getById({
    projectId: input.runtime.projectId,
    id: input.job.id,
  })
  if (!existing) {
    const workflow = input.runtime.sixb.workflows.getById(input.job.workflowId)
    const snapshot = workflow
      ? snapshotWorkflowInput({
          workflow,
          value: input.job.input ?? {},
          valueTypesById: input.runtime.ontology.getValueTypesById(),
        })
      : {}
    await queueWorkflowRunFixture(input.runtime, {
      id: input.job.id,
      projectId: input.runtime.projectId,
      workflowId: input.job.workflowId,
      input: snapshot,
    })
    existing = await input.runtime.workflowRuns.getById({
      projectId: input.runtime.projectId,
      id: input.job.id,
    })
  }
  if (!existing) throw new Error("Expected durable workflow run.")
  const durableExecution = await input.runtime.storage.executions.getById({
    projectId: input.runtime.projectId,
    id: existing.executionId,
  })
  if (!durableExecution) throw new Error("Expected durable workflow execution.")
  const host = (input.runtime as WorkflowWorkerContext & { host: WorkflowWorkerHost }).host
  const bound = bindDurablePrimitiveExecution(host, {
    execution: durableExecution,
    primitive: { kind: "workflow", id: existing.workflowId, runId: existing.id },
  })
  return claimedWorkflowJob({
    ...input,
    runtime: { ...input.runtime, sixb: bound.sixb },
  })
}

describe("runWorkflowJob", () => {
  test("notifies lifecycle observer after storage transitions", async () => {
    const workflow = defineWorkflow("observed-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    const calls: string[] = []
    const observer: WorkflowRunObserver = {
      async onRunStarted(run) {
        const stored = await sixb.storage.workflowRuns!.getById({
          projectId: sixb.id,
          id: run.id,
        })
        calls.push(`run-started:${stored?.status}`)
      },
      async onNodeStarted(node, context) {
        calls.push(`node-started:${node.nodeIndex}/${context.totalNodes}:${node.status}`)
      },
      async onNodeFinished(node) {
        calls.push(`node-finished:${node.nodeIndex}:${node.status}`)
      },
      async onRunFinished(run) {
        calls.push(`run-finished:${run.status}`)
      },
    }
    const workflowInput = {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    }
    await queueWorkflowRunFixture(sixb, {
      id: "wfrun_observed",
      projectId: sixb.id,
      workflowId: workflow.id,
      input: workflowInput,
      queuedAt: new Date("2026-05-08T09:59:00.000Z"),
    })

    await runWorkflowJob({
      runtime: createRuntime(sixb),
      job: {
        id: "wfrun_observed",
        workflowId: workflow.id,
        input: workflowInput,
      },
      observer,
    })

    const run = await sixb.storage.workflowRuns!.getById({
      projectId: sixb.id,
      id: "wfrun_observed",
    })

    expect(run?.queuedAt?.toISOString()).toBe("2026-05-08T09:59:00.000Z")
    expect(calls).toEqual([
      "run-started:running",
      "node-started:0/1:running",
      "node-finished:0:succeeded",
      "run-finished:succeeded",
    ])
  })

  test("leaves a finished run to a duplicate requested job", async () => {
    const workflow = defineWorkflow("idempotent-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    const job = {
      id: "wfrun_idempotent",
      workflowId: workflow.id,
      input: {
        transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
      },
    }

    const first = await runWorkflowJob({
      runtime: createRuntime(sixb),
      job,
    })
    expect(first.status).toBe("succeeded")

    const duplicate = await sixb.storage.workflowRuns!.startOrReclaim({
      projectId: sixb.id,
      id: job.id,
      execution: testRunExecution(job.id),
    })
    expect(duplicate.outcome).toBe("settled")
  })

  test("reclaims a running delivery and resumes from its deterministic node", async () => {
    const workflow = defineWorkflow("recover-running-workflow")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
      .then(reviewInvoiceMatch)
    const sixb = createSixb({ workflows: [workflow] })
    const input = {
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    } as const
    const firstOutput = {
      transaction: input.transaction,
      invoice: { objectTypeId: "Invoice", primaryId: "inv_1" },
      confidence: 0.98,
    } as const
    const runs = sixb.storage.workflowRuns!
    await queueWorkflowRunFixture(sixb, {
      id: "wfrun_recovered",
      projectId: sixb.id,
      workflowId: workflow.id,
      input,
    })
    await startTestRun(runs, {
      id: "wfrun_recovered",
      projectId: sixb.id,
      execution: {
        token: "workflow-exec-old",
        queueLeaseExpiresAt: new Date("2026-05-08T10:05:00.000Z"),
      },
    })
    await runs.nodes.start({
      id: "wfrun_recovered:node:0",
      projectId: sixb.id,
      workflowRunId: "wfrun_recovered",
      workflowId: workflow.id,
      nodeIndex: 0,
      nodeType: "step",
      nodeId: findBestInvoice.id,
      nodeKey: "findBestInvoice",
      input,
      executionToken: "workflow-exec-old",
    })
    await runs.nodes.finish({
      id: "wfrun_recovered:node:0",
      projectId: sixb.id,
      status: "succeeded",
      output: firstOutput,
      executionToken: "workflow-exec-old",
    })
    await runs.nodes.start({
      id: "wfrun_recovered:node:1",
      projectId: sixb.id,
      workflowRunId: "wfrun_recovered",
      workflowId: workflow.id,
      nodeIndex: 1,
      nodeType: "step",
      nodeId: reviewInvoiceMatch.id,
      nodeKey: "reviewInvoiceMatch",
      input: firstOutput,
      executionToken: "workflow-exec-old",
    })

    const result = await runWorkflowJob({
      runtime: createRuntime(sixb),
      job: {
        id: "wfrun_recovered",
        workflowId: workflow.id,
        input,
        execution: {
          token: "workflow-exec-new",
          queueLeaseExpiresAt: new Date("2026-05-08T10:10:00.000Z"),
        },
      },
    })

    expect(result.status).toBe("succeeded")
    expect(result.nodes).toHaveLength(2)
    expect(result.steps.reviewInvoiceMatch).toEqual({ invoice: firstOutput.invoice })
    expect((await runs.getById({ projectId: sixb.id, id: result.id }))?.attempt).toBe(2)
  })

  test("runs direct and mapped step dataflow sequentially", async () => {
    const workflow = defineWorkflow("reconcile-transaction")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(reviewInvoiceMatch, ({ input, steps }) => ({
        transaction: input.transaction,
        invoice: steps.findBestInvoice.invoice,
        confidence: steps.findBestInvoice.confidence,
      }))
    const sixb = createSixb({ workflows: [workflow] })

    const result = await runWorkflowJob({
      runtime: createRuntime(sixb),
      job: {
        id: "wfrun_1",
        workflowId: workflow.id,
        input: {
          transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
        },
      },
    })

    expect(result.run.status).toBe("succeeded")
    expect(result.run.output).toEqual(result.nodes[1]?.output)
    expect(result.nodes.map((node) => node.nodeId)).toEqual([
      "find-best-invoice",
      "review-invoice-match",
    ])
    expect(result.steps.findBestInvoice.invoice).toEqual({
      objectTypeId: "Invoice",
      primaryId: "inv_1",
    })
    expect(result.steps.reviewInvoiceMatch.invoice).toEqual({
      objectTypeId: "Invoice",
      primaryId: "inv_1",
    })
  })

  // Before the fix the next step got every field and rejected `amount`: reproduce by making
  // `resolveNodeInput` in nodes/mapper.ts return `context.state.current` unchanged.
  test("hands a step only the fields it declares from the step before it", async () => {
    const workflow = defineWorkflow("prepare-then-match")
      .input({ transaction: ref(Transaction) })
      .then(prepareInvoice)
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })

    const result = await runWorkflowJob({
      runtime: createRuntime(sixb),
      job: {
        id: "wfrun_declared_fields",
        workflowId: workflow.id,
        input: { transaction: { objectTypeId: "Transaction", primaryId: "txn_1" } },
      },
    })

    expect(result.run.status).toBe("succeeded")
    expect(result.nodes[1]?.input).toEqual({
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })
  })

  test("suspends workflow runs at intervention nodes", async () => {
    const workflow = defineWorkflow("intervention-suspends")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(reviewBeforeAttach)
    const sixb = createSixb({ workflows: [workflow] })

    const result = await runWorkflowJob({
      runtime: createRuntime(sixb),
      job: {
        id: "wfrun_intervention_waiting",
        workflowId: workflow.id,
        input: {
          transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
        },
      },
      observer: new EventsRuntimeWorkflowRunObserver(sixb.events),
    })

    const run = await sixb.storage.workflowRuns!.getById({
      projectId: sixb.id,
      id: "wfrun_intervention_waiting",
    })
    const nodes = await sixb.storage.workflowRuns!.nodes.list({
      projectId: sixb.id,
      workflowRunId: "wfrun_intervention_waiting",
      order: "asc",
    })
    const interventions = await sixb.storage.workflowInterventions!.list({
      projectId: sixb.id,
    })
    const events = await sixb.events.read({
      types: [
        "workflow.run.started",
        "workflow.run.node.started",
        "workflow.run.node.finished",
        "workflow.intervention.requested",
        "workflow.run.node.waiting",
        "workflow.run.waiting",
        "workflow.run.finished",
      ],
    })

    expect(result.status).toBe("waiting")
    expect(run?.status).toBe("waiting")
    expect(nodes.nodes.map((node) => `${node.nodeId}:${node.status}`)).toEqual([
      "find-best-invoice:succeeded",
      "review-before-attach:waiting",
    ])
    expect(interventions.total).toBe(1)
    expect(interventions.interventions[0]).toMatchObject({
      id: "wfrun_intervention_waiting:intervention:1",
      workflowId: workflow.id,
      workflowRunId: "wfrun_intervention_waiting",
      nodeRunId: "wfrun_intervention_waiting:node:1",
      nodeIndex: 1,
      nodeId: "review-before-attach",
      nodeKey: "reviewBeforeAttach",
      interventionId: "review-before-attach",
      status: "pending",
      input: {
        transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
        invoice: { objectTypeId: "Invoice", primaryId: "inv_1" },
        confidence: 0.98,
      },
      defaultResponse: {
        invoice: { objectTypeId: "Invoice", primaryId: "inv_1" },
      },
    })
    expect(events.map((event) => event.type)).toEqual([
      "workflow.run.started",
      "workflow.run.node.started",
      "workflow.run.node.finished",
      "workflow.run.node.started",
      "workflow.intervention.requested",
      "workflow.run.node.waiting",
      "workflow.run.waiting",
    ])
    expect(events[4]?.payload).toMatchObject({
      workflowId: workflow.id,
      runId: "wfrun_intervention_waiting",
      nodeRunId: "wfrun_intervention_waiting:node:1",
      interventionId: "review-before-attach",
      pendingInterventionId: "wfrun_intervention_waiting:intervention:1",
    })
  })

  test("parks at an agent node and resumes from its validated structured output", async () => {
    const finance = defineGroup("finance")
    const configuredStep = defineAgentStep("resolve-invoice-with-agent", {
      model: agentStepModel,
      instructions: "Resolve the best matching invoice.",
      groups: [finance],
    })
      .input({ transaction: ref(Transaction) })
      .output({ invoice: ref(Invoice), confidence: "double", reason: "string" })
      .prompt(({ input }) => `Resolve transaction '${input.transaction.primaryId}'.`)
    const workflow = defineWorkflow("agent-resolves-invoice")
      .input({ transaction: ref(Transaction) })
      .then(configuredStep)
    const sixb = createSixb({ workflows: [workflow], groups: [finance] })
    const runtime = createRuntime(sixb)

    const waiting = await runWorkflowJob({
      runtime,
      job: {
        id: "wfrun_agent_resolution",
        workflowId: workflow.id,
        input: {
          transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
        },
      },
      observer: new EventsRuntimeWorkflowRunObserver(sixb.events),
    })

    expect(waiting.status).toBe("waiting")
    const node = waiting.nodes[0]
    expect(node).toMatchObject({ nodeType: "agent", status: "waiting" })
    const execution = await sixb.storage.workflowRuns!.agentNodes.getByNodeRunId({
      projectId: sixb.id,
      nodeRunId: node!.id,
    })
    expect(execution).toMatchObject({
      actorId: workflowAgentStepActorId(workflow.id, configuredStep.id),
      status: "queued",
      prompt: "Resolve transaction 'txn_1'.",
    })
    const auth = sixb.storage.auth
    if (!auth) throw new Error("Expected auth storage in test runtime.")
    const actorId = workflowAgentStepActorId(workflow.id, configuredStep.id)
    const serviceAccountId = agentServiceAccountId(actorId)
    expect(
      await auth.serviceAccounts.getById({ projectId: sixb.id, id: serviceAccountId })
    ).toMatchObject({
      id: serviceAccountId,
      status: "active",
    })
    expect(
      await auth.serviceAccountGroupMemberships.listForServiceAccount({
        projectId: sixb.id,
        serviceAccountId,
      })
    ).toEqual([
      expect.objectContaining({
        serviceAccountId,
        groupId: finance.id,
        source: "agent",
      }),
    ])
    const waitingEvents = await sixb.events.read({ topics: ["workflows"] })
    expect(waitingEvents.map((event) => event.type)).toEqual([
      "workflow.run.started",
      "workflow.run.node.started",
      "workflow.run.node.waiting",
      "workflow.run.waiting",
    ])
    expect(waitingEvents[2]?.payload).toMatchObject({
      workflowId: workflow.id,
      runId: waiting.id,
      nodeRunId: node!.id,
      nodeType: "agent",
    })
    const [queuedAgentJob] = await sixb.queues.agents.claim({
      projectId: sixb.id,
      workerId: "agent-test-worker",
    })
    expect(queuedAgentJob?.job).toMatchObject({
      type: "agent.workflow-node.requested",
      payload: { nodeRunId: node!.id },
    })

    const token = "agent_execution_1"
    await sixb.storage.workflowRuns!.agentNodes.start({
      projectId: sixb.id,
      nodeRunId: node!.id,
      execution: {
        token,
        queueLeaseExpiresAt: new Date("2026-05-08T10:15:00.000Z"),
      },
    })
    const output = {
      invoice: { objectTypeId: "Invoice", primaryId: "inv_1" },
      confidence: 0.97,
      reason: "Matching amount and supplier.",
    } as const
    await sixb.storage.transaction(async (tx) => {
      await tx.workflowRuns!.agentNodes.finish({
        projectId: sixb.id,
        nodeRunId: node!.id,
        executionToken: token,
        status: "succeeded",
      })
      await tx.workflowRuns!.nodes.finish({
        projectId: sixb.id,
        id: node!.id,
        status: "succeeded",
        output,
      })
    })

    const resumed = await runWorkflowResumeJob({
      runtime,
      job: {
        id: waiting.id,
        workflowId: workflow.id,
        nodeRunId: node!.id,
      },
    })
    expect(resumed.status).toBe("succeeded")
    expect(resumed.run.output).toEqual(output)
    expect(resumed.steps.resolveInvoiceWithAgent).toEqual(output)
  })

  // Regression proof: remove the later-node check in createForAgentNodeResume. The stale resume
  // then takes the run out of `waiting` and re-runs the approval after the agent node.
  test("treats a repeated agent resume as handled once the run waits on a later node", async () => {
    const confirmInvoice = defineIntervention("confirm-resolved-invoice")
      .input({ invoice: ref(Invoice), confidence: "double", reason: "string" })
      .response({ approved: "boolean" })
    const workflow = defineWorkflow("agent-then-approval")
      .input({ transaction: ref(Transaction) })
      .then(resolveInvoiceWithAgent)
      .then(confirmInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    const runtime = createRuntime(sixb)
    const runs = sixb.storage.workflowRuns!
    const parked = await runWorkflowJob({
      runtime,
      job: {
        id: "wfrun_repeated_agent_resume",
        workflowId: workflow.id,
        input: { transaction: { objectTypeId: "Transaction", primaryId: "txn_1" } },
      },
    })
    const agentNode = parked.nodes[0]!
    const token = "agent_execution_1"
    await runs.agentNodes.start({
      projectId: sixb.id,
      nodeRunId: agentNode.id,
      execution: { token, queueLeaseExpiresAt: new Date("2026-05-08T10:15:00.000Z") },
    })
    await runs.agentNodes.finish({
      projectId: sixb.id,
      nodeRunId: agentNode.id,
      executionToken: token,
      status: "succeeded",
    })
    await runs.nodes.finish({
      projectId: sixb.id,
      id: agentNode.id,
      status: "succeeded",
      output: {
        invoice: { objectTypeId: "Invoice", primaryId: "inv_1" },
        confidence: 0.97,
        reason: "Matching amount and supplier.",
      },
    })
    const resume = {
      runtime,
      job: { id: parked.id, workflowId: workflow.id, nodeRunId: agentNode.id },
    }
    expect((await runWorkflowResumeJob(resume)).status).toBe("waiting")
    const listNodes = () =>
      runs.nodes.list({ projectId: sixb.id, workflowRunId: parked.id, order: "asc" })
    const nodesWaitingOnApproval = await listNodes()

    const repeated = await runWorkflowResumeJob(resume)

    expect(repeated.status).toBe("waiting")
    expect(await runs.getById({ projectId: sixb.id, id: parked.id })).toMatchObject({
      status: "waiting",
    })
    expect(await listNodes()).toEqual(nodesWaitingOnApproval)
  })

  test("isolates lifecycle observer failures from the run and from later notifications", async () => {
    const workflow = defineWorkflow("agent-waiting-observer-fails")
      .input({ transaction: ref(Transaction) })
      .then(resolveInvoiceWithAgent)
    const sixb = createSixb({ workflows: [workflow] })
    const reportedFailures: unknown[] = []
    let runWaitingNotified = false
    const observer: WorkflowRunObserver = {
      async onRunStarted() {
        throw new Error("run started observer failed")
      },
      onNodeStarted: async () => undefined,
      async onNodeWaiting() {
        throw new Error("node waiting observer failed")
      },
      async onRunWaiting() {
        runWaitingNotified = true
      },
      onNodeFinished: async () => undefined,
      onRunFinished: async () => undefined,
    }

    const originalConsoleError = console.error
    console.error = () => undefined
    try {
      const result = await runWorkflowJob({
        runtime: createRuntime(sixb),
        job: {
          id: "wfrun_agent_waiting_observer_fails",
          workflowId: workflow.id,
          input: {
            transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
          },
        },
        observer,
        onRunFailed: (error) => reportedFailures.push(error),
      })

      expect(result.status).toBe("waiting")
      expect(runWaitingNotified).toBe(true)
      expect(reportedFailures).toHaveLength(0)
    } finally {
      console.error = originalConsoleError
    }
  })

  test("resumes submitted interventions and continues workflow dataflow", async () => {
    const workflow = defineWorkflow("intervention-resumes")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(reviewBeforeAttach)
      .then(attachReviewedInvoice, ({ steps }) => ({
        invoice: steps.reviewBeforeAttach.invoice,
      }))
    const sixb = createSixb({ workflows: [workflow] })
    const runtime = createRuntime(sixb)
    const observer = new EventsRuntimeWorkflowRunObserver(sixb.events)

    const waiting = await runWorkflowJob({
      runtime,
      job: {
        id: "wfrun_resume",
        workflowId: workflow.id,
        input: {
          transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
        },
      },
      observer,
    })

    expect(waiting.status).toBe("waiting")
    await sixb.storage.workflowInterventions!.submit({
      projectId: sixb.id,
      id: "wfrun_resume:intervention:1",
      response: {
        invoice: { objectTypeId: "Invoice", primaryId: "inv_reviewed" },
      },
      submittedAt: new Date("2026-05-08T12:00:00.000Z"),
    })

    const resumed = await runWorkflowResumeJob({
      runtime,
      job: {
        id: "wfrun_resume",
        workflowId: workflow.id,
        nodeRunId: "wfrun_resume:node:1",
      },
      observer,
    })

    const run = await sixb.storage.workflowRuns!.getById({
      projectId: sixb.id,
      id: "wfrun_resume",
    })
    const nodes = await sixb.storage.workflowRuns!.nodes.list({
      projectId: sixb.id,
      workflowRunId: "wfrun_resume",
      order: "asc",
    })
    const events = await sixb.events.read({
      types: ["workflow.run.node.finished", "workflow.run.node.started", "workflow.run.finished"],
    })

    expect(resumed.status).toBe("succeeded")
    expect(run?.status).toBe("succeeded")
    expect(run?.output).toEqual(nodes.nodes[2]?.output)
    expect(nodes.nodes.map((node) => `${node.nodeId}:${node.status}`)).toEqual([
      "find-best-invoice:succeeded",
      "review-before-attach:succeeded",
      "attach-reviewed-invoice:succeeded",
    ])
    expect(nodes.nodes[1]?.output).toEqual({
      invoice: { objectTypeId: "Invoice", primaryId: "inv_reviewed" },
    })
    expect(resumed.steps.reviewBeforeAttach.invoice).toEqual({
      objectTypeId: "Invoice",
      primaryId: "inv_reviewed",
    })
    expect(resumed.steps.attachReviewedInvoice.invoice).toEqual({
      objectTypeId: "Invoice",
      primaryId: "inv_reviewed",
    })
    expect(events.map((event) => event.type)).toEqual([
      "workflow.run.node.started",
      "workflow.run.node.finished",
      "workflow.run.node.started",
      "workflow.run.node.finished",
      "workflow.run.node.started",
      "workflow.run.node.finished",
      "workflow.run.finished",
    ])

    const duplicate = await runWorkflowResumeJob({
      runtime,
      job: {
        id: "wfrun_resume",
        workflowId: workflow.id,
        nodeRunId: "wfrun_resume:node:1",
      },
      observer,
    })
    const afterDuplicate = await sixb.storage.workflowRuns!.nodes.list({
      projectId: sixb.id,
      workflowRunId: "wfrun_resume",
      order: "asc",
    })

    expect(duplicate.status).toBe("succeeded")
    expect(afterDuplicate.nodes.map((node) => node.id)).toEqual(nodes.nodes.map((node) => node.id))
  })

  test("rejects a foreign resume node before recovering a running delivery", async () => {
    const workflow = defineWorkflow("intervention-resume-identity")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(reviewBeforeAttach)
    const sixb = createSixb({ workflows: [workflow] })
    const runtime = createRuntime(sixb)

    for (const id of ["wfrun_resume_owner", "wfrun_resume_other"]) {
      await runWorkflowJob({
        runtime,
        job: {
          id,
          workflowId: workflow.id,
          input: {
            transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
          },
        },
      })
    }

    await sixb.storage.workflowRuns!.resume({
      projectId: sixb.id,
      id: "wfrun_resume_owner",
    })

    await expect(
      runWorkflowResumeJob({
        runtime,
        job: {
          id: "wfrun_resume_owner",
          workflowId: workflow.id,
          nodeRunId: "wfrun_resume_other:node:1",
        },
      })
    ).rejects.toMatchObject({
      code: "internal.unexpected",
      message: expect.stringContaining("does not match run 'wfrun_resume_owner'"),
    })

    const run = await sixb.storage.workflowRuns!.getById({
      projectId: sixb.id,
      id: "wfrun_resume_owner",
    })
    expect(run?.status).toBe("running")
  })

  // Before the fix the second delivery recovered the run the first had resumed and reran its step:
  // reproduce by deleting `assertHeldByThisDelivery` in workflow-run-session.ts.
  test("leaves a run another delivery of its wake resumed to that delivery", async () => {
    const gate = Promise.withResolvers<void>()
    let attached = 0
    const attachAfterGate = defineWorkflowStep("attach-reviewed-invoice")
      .input({ invoice: ref(Invoice) })
      .output({ invoice: ref(Invoice) })
      .run(async ({ input }) => {
        attached += 1
        await gate.promise
        return { invoice: input.invoice }
      })
    const workflow = defineWorkflow("two-deliveries-one-wake")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
      .then(reviewBeforeAttach)
      .then(attachAfterGate)
    const sixb = createSixb({ workflows: [workflow] })
    const runtime = createRuntime(sixb)
    const runId = "wfrun_two_deliveries"
    const job = { id: runId, workflowId: workflow.id, nodeRunId: `${runId}:node:1` }

    await runWorkflowJob({
      runtime,
      job: { id: runId, workflowId: workflow.id, input: { transaction: transactionRef } },
    })
    await submitAndWake(sixb, runId, 1, { invoice: invoiceRef })

    const first = executeWorkflowResumeJob({
      runtime,
      job: { ...job, execution: testRunExecution(runId, "first-delivery") },
    })
    await waitUntil(() => attached === 1)

    const second = await executeWorkflowResumeJob({
      runtime,
      job: { ...job, execution: testRunExecution(runId, "second-delivery") },
    }).catch((error: unknown) => error)

    gate.resolve()
    expect((await first).status).toBe("succeeded")
    expect(second).toBeInstanceOf(RunOwnedElsewhereError)
    expect(attached).toBe(1)
  })

  // Before the fix the late delivery failed the run at the review it waited on next: reproduce by
  // making the `waitsOnNode` check in `createForInterventionResume` throw instead of settling.
  test("leaves a run that moved on to its next review to it, on a late delivery", async () => {
    const secondReview = defineIntervention("second-review")
      .input({ invoice: ref(Invoice) })
      .response({ invoice: ref(Invoice) })
    const workflow = defineWorkflow("late-delivery")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
      .then(reviewBeforeAttach)
      .then(secondReview)
    const sixb = createSixb({ workflows: [workflow] })
    const runtime = createRuntime(sixb)
    const runId = "wfrun_late_delivery"
    const firstWake = { id: runId, workflowId: workflow.id, nodeRunId: `${runId}:node:1` }

    await runWorkflowJob({
      runtime,
      job: { id: runId, workflowId: workflow.id, input: { transaction: transactionRef } },
    })
    await submitAndWake(sixb, runId, 1, { invoice: invoiceRef })
    await executeWorkflowResumeJob({
      runtime,
      job: { ...firstWake, execution: testRunExecution(runId, "first-delivery") },
    })

    const late = await executeWorkflowResumeJob({
      runtime,
      job: { ...firstWake, execution: testRunExecution(runId, "late-delivery") },
    })
    await failRunThatCannotResume(
      {
        projectId: sixb.id,
        storage: sixb.storage,
        workflow,
        runId,
        nodeRunId: firstWake.nodeRunId,
      },
      new WorkflowValidationError("[Test] The late delivery's own failure.")
    )

    const run = await sixb.storage.workflowRuns!.getById({ projectId: sixb.id, id: runId })
    const review = await sixb.storage.workflowInterventions!.getById({
      projectId: sixb.id,
      id: `${runId}:intervention:2`,
    })
    expect(late.status).toBe("waiting")
    expect(run).toMatchObject({ status: "waiting", wait: { nodeRunId: `${runId}:node:2` } })
    expect(review?.status).toBe("pending")
  })

  // Before the fix the resume and the review's answer were two writes: a crash between them left a
  // running run with a waiting review, which recovery fails. Reproduce by finishing the review
  // node after `resumeWorkflowRun`'s transaction, and the run below is no longer waiting.
  test("records a review's answer with the resume, so a crash between them loses neither", async () => {
    const workflow = defineWorkflow("answer-with-resume")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
      .then(reviewBeforeAttach)
      .then(attachReviewedInvoice, ({ steps }) => ({ invoice: steps.reviewBeforeAttach.invoice }))
    const sixb = createSixb({ workflows: [workflow] })
    const runtime = createRuntime(sixb)
    const runId = "wfrun_answer_with_resume"
    const job = { id: runId, workflowId: workflow.id, nodeRunId: `${runId}:node:1` }

    await runWorkflowJob({
      runtime,
      job: { id: runId, workflowId: workflow.id, input: { transaction: transactionRef } },
    })
    await submitAndWake(sixb, runId, 1, { invoice: invoiceRef })

    // The worker dies as it records the answer, inside the resume's transaction.
    const crashed = await executeWorkflowResumeJob({
      runtime: { ...runtime, storage: dyingAt(sixb.storage, job.nodeRunId) },
      job: { ...job, execution: testRunExecution(runId, "crashed-delivery") },
    }).catch((error: unknown) => error)

    const afterCrash = await sixb.storage.workflowRuns!.getById({ projectId: sixb.id, id: runId })
    const resumed = await executeWorkflowResumeJob({
      runtime,
      job: { ...job, execution: testRunExecution(runId, "next-delivery") },
    })

    expect(crashed).toBeInstanceOf(Error)
    expect(afterCrash).toMatchObject({ status: "waiting", wait: { nodeRunId: job.nodeRunId } })
    expect(afterCrash?.wait?.wakeAt).toBeInstanceOf(Date)
    expect(resumed.status).toBe("succeeded")
  })

  test("ends a run whose submitted response no longer fits, naming the node", async () => {
    // Before the fix this run stayed `waiting` forever: reproduce by making `cannotResume` in
    // run-workflow-job.ts return false, and the run below is still waiting.
    const workflow = defineWorkflow("intervention-invalid-response")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(reviewBeforeAttach)
      .then(attachReviewedInvoice, ({ steps }) => ({
        invoice: steps.reviewBeforeAttach.invoice,
      }))
    const sixb = createSixb({ workflows: [workflow] })
    const runtime = createRuntime(sixb)

    await runWorkflowJob({
      runtime,
      job: {
        id: "wfrun_invalid_resume_response",
        workflowId: workflow.id,
        input: {
          transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
        },
      },
    })
    await sixb.storage.workflowInterventions!.submit({
      projectId: sixb.id,
      id: "wfrun_invalid_resume_response:intervention:1",
      response: {
        invoice: { objectTypeId: "Transaction", primaryId: "txn_1" },
      },
    })

    const error = await runWorkflowResumeJob({
      runtime,
      job: {
        id: "wfrun_invalid_resume_response",
        workflowId: workflow.id,
        nodeRunId: "wfrun_invalid_resume_response:node:1",
      },
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(WorkflowValidationError)

    const run = await sixb.storage.workflowRuns!.getById({
      projectId: sixb.id,
      id: "wfrun_invalid_resume_response",
    })
    const nodes = await sixb.storage.workflowRuns!.nodes.list({
      projectId: sixb.id,
      workflowRunId: "wfrun_invalid_resume_response",
      order: "asc",
    })

    expect(run).toMatchObject({
      status: "failed",
      error: {
        code: "workflow.node_failed",
        message:
          "Workflow node execution failed. It could not resume at node 'review-before-attach'.",
        details: {
          nodeId: "review-before-attach",
          nodeRunId: "wfrun_invalid_resume_response:node:1",
        },
      },
    })
    expect(run?.wait).toBeUndefined()
    expect(nodes.nodes.map((node) => `${node.nodeId}:${node.status}`)).toEqual([
      "find-best-invoice:succeeded",
      "review-before-attach:failed",
    ])
  })

  test("marks queued runs failed when validation fails before start", async () => {
    const workflow = defineWorkflow("queued-invalid-input")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    const observerCalls: string[] = []

    await queueWorkflowRunFixture(sixb, {
      id: "wfrun_queued_invalid_input",
      projectId: sixb.id,
      workflowId: workflow.id,
      input: {},
    })

    await expect(
      runWorkflowJob({
        runtime: createRuntime(sixb),
        job: {
          id: "wfrun_queued_invalid_input",
          workflowId: workflow.id,
          input: {},
        },
        observer: {
          onRunStarted: async () => undefined,
          onNodeStarted: async () => undefined,
          onNodeFinished: async () => undefined,
          onRunFinished: async (run) => {
            observerCalls.push(`${run.status}:${run.error?.message}`)
          },
        },
      })
    ).rejects.toBeInstanceOf(WorkflowValidationError)

    const run = await sixb.storage.workflowRuns!.getById({
      projectId: sixb.id,
      id: "wfrun_queued_invalid_input",
    })
    expect(run?.status).toBe("failed")
    expect(observerCalls).toHaveLength(1)
    expect(observerCalls[0]).toBe("failed:An unexpected internal error occurred.")
  })

  test("marks the active step and workflow failed when step output validation fails", async () => {
    const workflow = defineWorkflow("invalid-output-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(invalidOutputStep)
    const sixb = createSixb({ workflows: [workflow] })

    await expect(
      runWorkflowJob({
        runtime: createRuntime(sixb),
        job: {
          id: "wfrun_invalid_output",
          workflowId: workflow.id,
          input: {
            transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
          },
        },
      })
    ).rejects.toBeInstanceOf(WorkflowValidationError)

    const run = await sixb.storage.workflowRuns!.getById({
      projectId: sixb.id,
      id: "wfrun_invalid_output",
    })
    const nodes = await sixb.storage.workflowRuns!.nodes.list({
      projectId: sixb.id,
      workflowRunId: "wfrun_invalid_output",
    })
    expect(run?.status).toBe("failed")
    expect(nodes.nodes).toHaveLength(1)
    expect(nodes.nodes[0]?.status).toBe("failed")
    expect(run?.error).toMatchObject({
      code: "workflow.node_failed",
      retryable: false,
      details: {
        workflowId: workflow.id,
        workflowRunId: "wfrun_invalid_output",
        nodeId: invalidOutputStep.id,
        nodeRunId: "wfrun_invalid_output:node:0",
        stepId: invalidOutputStep.id,
      },
    })
    expect(nodes.nodes[0]?.error).toEqual(run?.error)
    expect(nodes.nodes[0]?.error?.message).toBe("Workflow node execution failed.")
  })

  test("marks the active step and workflow failed when a step handler throws", async () => {
    const workflow = defineWorkflow("failing-step-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(failingStep, ({ steps }) => ({
        invoice: steps.findBestInvoice.invoice,
      }))
    const sixb = createSixb({ workflows: [workflow] })

    await expect(
      runWorkflowJob({
        runtime: createRuntime(sixb),
        job: {
          id: "wfrun_step_failed",
          workflowId: workflow.id,
          input: {
            transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
          },
        },
      })
    ).rejects.toThrow("step exploded")

    const run = await sixb.storage.workflowRuns!.getById({
      projectId: sixb.id,
      id: "wfrun_step_failed",
    })
    const nodes = await sixb.storage.workflowRuns!.nodes.list({
      projectId: sixb.id,
      workflowRunId: "wfrun_step_failed",
      order: "asc",
    })
    expect(run?.status).toBe("failed")
    expect(nodes.nodes.map((node) => node.status)).toEqual(["succeeded", "failed"])
    expect(run?.error).toMatchObject({
      code: "workflow.node_failed",
      retryable: false,
      details: {
        workflowId: workflow.id,
        workflowRunId: "wfrun_step_failed",
        nodeId: failingStep.id,
        nodeRunId: "wfrun_step_failed:node:1",
        stepId: failingStep.id,
      },
    })
    expect(nodes.nodes[1]?.error).toMatchObject({
      code: "workflow.node_failed",
      retryable: false,
      details: {
        workflowId: workflow.id,
        workflowRunId: "wfrun_step_failed",
        nodeId: failingStep.id,
        nodeRunId: "wfrun_step_failed:node:1",
        stepId: failingStep.id,
      },
    })
    expect(nodes.nodes[1]?.error).toEqual(run?.error)
    expect(nodes.nodes[1]?.error?.message).toBe("Workflow node execution failed.")
  })

  test("preserves the cause and run details when workflow finalization fails after side effects", async () => {
    const workflow = defineWorkflow("bookkeeping-failure-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    const runtime = createRuntime(sixb)
    const finish = runtime.workflowRuns.finish.bind(runtime.workflowRuns)
    const finishCause = new Error("workflow finish unavailable")
    runtime.workflowRuns.finish = async (input) => {
      if (input.status === "succeeded") {
        throw finishCause
      }
      return finish(input)
    }

    await expect(
      runWorkflowJob({
        runtime,
        job: {
          id: "wfrun_bookkeeping_failed",
          workflowId: workflow.id,
          input: {
            transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
          },
        },
      })
    ).rejects.toMatchObject({
      code: "internal.unexpected",
      retryable: false,
      cause: finishCause,
      message:
        "[SixbWorkflowWorker] Workflow 'bookkeeping-failure-workflow' executed side effects, but failed to finalize workflow run 'wfrun_bookkeeping_failed'. The workflow state may need repair.",
      details: {
        workflowId: workflow.id,
        runId: "wfrun_bookkeeping_failed",
      },
    })

    const run = await runtime.workflowRuns.getById({
      projectId: sixb.id,
      id: "wfrun_bookkeeping_failed",
    })
    expect(run?.error).toMatchObject({
      code: "internal.unexpected",
      retryable: false,
      details: {
        workflowId: workflow.id,
        runId: "wfrun_bookkeeping_failed",
      },
    })
  })

  test("keeps node finalization failures out of the node-failed vocabulary", async () => {
    const workflow = defineWorkflow("node-finalization-failure-workflow")
      .input({ transaction: ref(Transaction) })
      .then(findBestInvoice)
    const sixb = createSixb({ workflows: [workflow] })
    const runtime = createRuntime(sixb)
    const finishNode = runtime.workflowRuns.nodes.finish.bind(runtime.workflowRuns.nodes)
    const finishCause = new Error("node finish unavailable")
    runtime.workflowRuns.nodes.finish = async (input) => {
      if (input.status === "succeeded") throw finishCause
      return finishNode(input)
    }

    await expect(
      runWorkflowJob({
        runtime,
        job: {
          id: "wfrun_node_finish_failed",
          workflowId: workflow.id,
          input: {
            transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
          },
        },
      })
    ).rejects.toMatchObject({
      code: "internal.unexpected",
      cause: finishCause,
      details: {
        workflowId: workflow.id,
        workflowRunId: "wfrun_node_finish_failed",
        nodeId: findBestInvoice.id,
        nodeRunId: "wfrun_node_finish_failed:node:0",
      },
    })

    const run = await runtime.workflowRuns.getById({
      projectId: sixb.id,
      id: "wfrun_node_finish_failed",
    })
    const node = await runtime.workflowRuns.nodes.getById({
      projectId: sixb.id,
      id: "wfrun_node_finish_failed:node:0",
    })
    expect(run?.error).toMatchObject({
      code: "internal.unexpected",
      retryable: false,
      details: {
        workflowId: workflow.id,
        workflowRunId: "wfrun_node_finish_failed",
        nodeId: findBestInvoice.id,
        nodeRunId: "wfrun_node_finish_failed:node:0",
      },
    })
    expect(node?.error).toEqual(run?.error)
  })

  test("uses the workflow input as output when every node is an action", async () => {
    actionHandlerCalls = 0
    const workflow = defineWorkflow("create-invoice-only-workflow")
      .input({ invoice: ref(Invoice) })
      .then(createInvoice)
    const sixb = createSixb({ actions: [createInvoice], workflows: [workflow] })
    const input = {
      invoice: { objectTypeId: "Invoice" as const, primaryId: "inv_1" },
    }

    const result = await runWorkflowJob({
      runtime: createRuntime(sixb),
      job: {
        id: "wfrun_action_only",
        workflowId: workflow.id,
        input,
      },
    })

    expect(result.nodes).toHaveLength(1)
    expect(result.nodes[0]?.nodeType).toBe("action")
    expect(result.run.output).toEqual(input)
  })

  test("runs action nodes to their terminal run under the workflow execution", async () => {
    actionHandlerCalls = 0
    const workflow = defineWorkflow("attach-invoice-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(attachInvoice, ({ input, steps }) => ({
        subject: input.transaction,
        params: {
          invoice: steps.findBestInvoice.invoice,
        },
      }))
    const sixb = createSixb({ actions: [attachInvoice], workflows: [workflow] })
    await createTestSixb(sixb).objects.upsert("Transaction", { id: "txn_1" })

    const result = await runWorkflowJob({
      runtime: createRuntime(sixb),
      job: {
        id: "wfrun_action",
        workflowId: workflow.id,
        input: {
          transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
        },
      },
    })

    expect(actionHandlerCalls).toBe(1)
    const actionRun = await getActionRun(sixb, "wfrun_action:action:1")
    expect(actionRun).toMatchObject({
      status: "succeeded",
      subject: {
        kind: "object",
        objectTypeId: "Transaction",
        primaryId: "txn_1",
      },
      actionId: "attach-invoice",
    })
    expect(result.nodes[1]?.status).toBe("succeeded")
    expect(result.nodes[1]?.output).toEqual({
      actionRunId: "wfrun_action:action:1",
    })
    expect(result.run.output).toEqual(result.nodes[0]?.output)

    const actionExecution = await sixb.storage.executions.getById({
      projectId: sixb.id,
      id: actionRun.executionId,
    })
    const workflowExecution = await sixb.storage.executions.getById({
      projectId: sixb.id,
      id: result.run.executionId,
    })
    expect(workflowExecution).not.toBeNull()
    expect(actionExecution).toMatchObject({
      executor: { type: "primitive", kind: "action", runId: "wfrun_action:action:1" },
      source: { type: "execution", executionId: result.run.executionId },
      correlationId: workflowExecution?.correlationId,
      authorizationRef: {
        type: "trustedPrimitive",
        primitive: {
          kind: "action",
          id: "attach-invoice",
          runId: "wfrun_action:action:1",
        },
      },
    })
  })

  test("runs global action nodes through the canonical action runtime", async () => {
    actionHandlerCalls = 0
    const workflow = defineWorkflow("create-invoice-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(createInvoice, ({ steps }) => ({
        params: {
          invoice: steps.findBestInvoice.invoice,
        },
      }))
    const sixb = createSixb({ actions: [createInvoice], workflows: [workflow] })

    const result = await runWorkflowJob({
      runtime: createRuntime(sixb),
      job: {
        id: "wfrun_global_action",
        workflowId: workflow.id,
        input: {
          transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
        },
      },
    })

    expect(actionHandlerCalls).toBe(1)
    expect(await getActionRun(sixb, "wfrun_global_action:action:1")).toMatchObject({
      subject: { kind: "none" },
      actionId: "create-invoice",
    })
    expect(result.nodes[1]?.status).toBe("succeeded")
    expect(result.nodes[1]?.output).toEqual({
      actionRunId: "wfrun_global_action:action:1",
    })
  })

  test("preserves action-node details without inventing a node run before preparation", async () => {
    const workflow = defineWorkflow("invalid-global-action-input-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(prepareAttachInvoiceAction)
      .then(createInvoice)
    const sixb = createSixb({ actions: [createInvoice], workflows: [workflow] })

    const expectedOriginalError = {
      code: "internal.unexpected",
      retryable: false,
      message:
        "[SixbWorkflowWorker] Workflow 'invalid-global-action-input-workflow' action node 'create-invoice' direct input must not include subject for a global action.",
      details: {
        actionId: createInvoice.id,
        workflowId: workflow.id,
        workflowRunId: "wfrun_invalid_global_action_input",
        nodeId: "create-invoice",
      },
    }
    const expectedFailure = {
      ...expectedOriginalError,
      code: "workflow.node_failed",
      message: "Workflow node execution failed.",
    }
    await expect(
      runWorkflowJob({
        runtime: createRuntime(sixb),
        job: {
          id: "wfrun_invalid_global_action_input",
          workflowId: workflow.id,
          input: {
            transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
          },
        },
      })
    ).rejects.toMatchObject(expectedOriginalError)

    const run = await sixb.storage.workflowRuns!.getById({
      projectId: sixb.id,
      id: "wfrun_invalid_global_action_input",
    })
    const nodes = await sixb.storage.workflowRuns!.nodes.list({
      projectId: sixb.id,
      workflowRunId: "wfrun_invalid_global_action_input",
      order: "asc",
    })
    expect(run?.error).toMatchObject(expectedFailure)
    expect(nodes.nodes.map((node) => node.nodeId)).toEqual([
      "find-best-invoice",
      "prepare-attach-invoice-action",
    ])
  })

  test("picks declared params from direct global action dataflow", async () => {
    actionHandlerCalls = 0
    const workflow = defineWorkflow("create-invoice-from-transaction-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(prepareInvoice)
      .then(createInvoiceFromTransaction)
    const sixb = createSixb({
      actions: [createInvoiceFromTransaction],
      workflows: [workflow],
    })

    const result = await runWorkflowJob({
      runtime: createRuntime(sixb),
      job: {
        id: "wfrun_pick_global_action_params",
        workflowId: workflow.id,
        input: {
          transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
        },
      },
    })

    const actionRun = await getActionRun(sixb, "wfrun_pick_global_action_params:action:1")
    expect(actionRun).toMatchObject({
      subject: { kind: "none" },
      actionId: "create-invoice-from-transaction",
    })
    expect(actionRun.params).toEqual({
      amount: 250,
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })
    expect(result.nodes[1]?.input).toEqual({
      params: {
        amount: 250,
        transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
      },
    })
    expect(result.nodes[1]?.status).toBe("succeeded")
  })

  test("runs object action nodes with direct dataflow", async () => {
    actionHandlerCalls = 0
    const workflow = defineWorkflow("attach-invoice-direct-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(prepareAttachInvoiceAction)
      .then(attachInvoice)
    const sixb = createSixb({ actions: [attachInvoice], workflows: [workflow] })
    await createTestSixb(sixb).objects.upsert("Transaction", { id: "txn_1" })

    const result = await runWorkflowJob({
      runtime: createRuntime(sixb),
      job: {
        id: "wfrun_object_action_direct",
        workflowId: workflow.id,
        input: {
          transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
        },
      },
    })

    expect(actionHandlerCalls).toBe(1)
    const actionRun = await getActionRun(sixb, "wfrun_object_action_direct:action:2")
    expect(actionRun).toMatchObject({
      subject: {
        kind: "object",
        objectTypeId: "Transaction",
        primaryId: "txn_1",
      },
      actionId: "attach-invoice",
    })
    expect(actionRun.params).toEqual({
      invoice: { objectTypeId: "Invoice", primaryId: "inv_1" },
    })
    expect(result.nodes[2]?.input).toEqual({
      subject: {
        kind: "object",
        objectTypeId: "Transaction",
        primaryId: "txn_1",
      },
      params: {
        invoice: { objectTypeId: "Invoice", primaryId: "inv_1" },
      },
    })
    expect(result.nodes[2]?.status).toBe("succeeded")
  })

  test("succeeds action nodes when only action effects fail", async () => {
    const workflow = defineWorkflow("action-effects-fail-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(attachInvoiceWithFailingNotice, ({ input, steps }) => ({
        subject: input.transaction,
        params: {
          invoice: steps.findBestInvoice.invoice,
        },
      }))
    const sixb = createSixb({ actions: [attachInvoiceWithFailingNotice], workflows: [workflow] })
    await createTestSixb(sixb).objects.upsert("Transaction", { id: "txn_1" })

    const result = await runWorkflowJob({
      runtime: createRuntime(sixb),
      job: {
        id: "wfrun_action_effects_failed",
        workflowId: workflow.id,
        input: {
          transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
        },
      },
    })
    // Effects run after the Action's request returns: wait for them to end.
    await drainActionRuns(sixb, 5_000)
    const actionRun = await sixb.storage.actionRuns!.getById({
      projectId: sixb.id,
      id: "wfrun_action_effects_failed:action:1",
    })

    expect(result.run.status).toBe("succeeded")
    expect(result.nodes[1]?.status).toBe("succeeded")
    expect(actionRun?.status).toBe("succeeded")
    expect(actionRun?.effects).toMatchObject({
      status: "failed",
      error: {
        message: "Action execution failed.",
        details: { phase: "effects" },
      },
    })
  })

  test("marks action node and workflow failed when the action run fails", async () => {
    const workflow = defineWorkflow("attach-invoice-fails-workflow")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(attachInvoiceRejected, ({ input, steps }) => ({
        subject: input.transaction,
        params: {
          invoice: steps.findBestInvoice.invoice,
        },
      }))
    const sixb = createSixb({ actions: [attachInvoiceRejected], workflows: [workflow] })
    await createTestSixb(sixb).objects.upsert("Transaction", { id: "txn_1" })

    await expect(
      runWorkflowJob({
        runtime: createRuntime(sixb),
        job: {
          id: "wfrun_action_run_failed",
          workflowId: workflow.id,
          input: {
            transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
          },
        },
      })
    ).rejects.toThrow("Action execution failed.")

    const run = await sixb.storage.workflowRuns!.getById({
      projectId: sixb.id,
      id: "wfrun_action_run_failed",
    })
    const nodes = await sixb.storage.workflowRuns!.nodes.list({
      projectId: sixb.id,
      workflowRunId: "wfrun_action_run_failed",
      order: "asc",
    })
    expect(run?.status).toBe("failed")
    expect(nodes.nodes.map((node) => node.status)).toEqual(["succeeded", "failed"])
    expect(run?.error).toMatchObject({
      code: "workflow.node_failed",
      retryable: false,
      details: {
        workflowId: workflow.id,
        workflowRunId: "wfrun_action_run_failed",
        nodeId: attachInvoiceRejected.id,
        nodeRunId: "wfrun_action_run_failed:node:1",
        actionId: attachInvoiceRejected.id,
        actionRunId: "wfrun_action_run_failed:action:1",
      },
    })
    expect(run?.error?.httpStatus).toBe(429)
    expect(nodes.nodes[1]?.error).toEqual(run?.error)
    expect(nodes.nodes[1]?.error?.message).toBe(
      "Workflow node execution failed. Action execution failed. Upstream request returned HTTP 429."
    )
  })

  test("fails clearly when the workflow is missing", async () => {
    const sixb = createSixb({})

    await expect(
      runWorkflowJob({
        runtime: createRuntime(sixb),
        job: {
          id: "wfrun_missing",
          workflowId: "missing-workflow",
          input: {},
        },
      })
    ).rejects.toMatchObject({
      code: "internal.unexpected",
      retryable: false,
      message: "[SixbWorkflowWorker] Unknown workflow 'missing-workflow'.",
      details: { workflowId: "missing-workflow", runId: "wfrun_missing" },
    })
  })

  test("does not invent a node row when a mapper throws before producing input", async () => {
    const workflow = defineWorkflow("mapper-throws")
      .input({
        transaction: ref(Transaction),
      })
      .then(findBestInvoice)
      .then(reviewInvoiceMatch, () => {
        throw new Error("mapper exploded")
      })
    const sixb = createSixb({ workflows: [workflow] })

    await expect(
      runWorkflowJob({
        runtime: createRuntime(sixb),
        job: {
          id: "wfrun_mapper_failed",
          workflowId: workflow.id,
          input: {
            transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
          },
        },
      })
    ).rejects.toThrow("mapper exploded")

    const run = await sixb.storage.workflowRuns!.getById({
      projectId: sixb.id,
      id: "wfrun_mapper_failed",
    })
    const nodes = await sixb.storage.workflowRuns!.nodes.list({
      projectId: sixb.id,
      workflowRunId: "wfrun_mapper_failed",
      order: "asc",
    })
    expect(run?.error).toMatchObject({
      code: "workflow.node_failed",
      retryable: false,
      details: {
        workflowId: workflow.id,
        workflowRunId: "wfrun_mapper_failed",
        nodeId: reviewInvoiceMatch.id,
        stepId: reviewInvoiceMatch.id,
      },
    })
    expect(nodes.nodes.map((node) => node.nodeId)).toEqual(["find-best-invoice"])
  })
})
