import { describe, expect, test } from "bun:test"
import {
  type AuthorizationContext,
  defineAction,
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  prop,
  type Queues,
  ref,
  SixbHost,
  type WorkflowDefinition,
  WorkflowValidationError,
} from "../src"
import { emptyGrantIndex } from "../src/authorization"
import { flushSixbErrors } from "../src/error-reporting/internal"
import { isSixbError } from "../src/errors/internal"
import { WorkflowRunError } from "../src/storage"
import { createTestSixb } from "../src/testing"
import { WorkflowRunDispatcher } from "../src/workflows/run-dispatch"
import { actionStepSimulation, childStepSimulation } from "../src/workflows/simulation"
import { createTestRuntimeDeps } from "./test-runtime-deps"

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
  .input({ transaction: ref(Transaction) })
  .output({ invoice: ref(Invoice) })
  .run(async () => ({ invoice: { objectTypeId: "Invoice", primaryId: "invoice:1" } }))

const draftInvoice = defineWorkflow("draft-invoice")
  .input({ transaction: ref(Transaction) })
  .then(findBestInvoice)

// Widened to the base type: only used for registration and id lookup, so it
// keeps the registered workflow array from instantiating two deep chain types.
const reviewTransaction: WorkflowDefinition = defineWorkflow("review-transaction")
  .input({ transaction: ref(Transaction) })
  .then(findBestInvoice)

const sendInvoice = defineAction("sendInvoice")
  .on(Invoice)
  .params({})
  .writeback(async () => ({ externalId: "qb_1" as string }))
  .edits(() => {})

const billInvoice = defineWorkflow("bill-invoice")
  .input({ invoice: ref(Invoice) })
  .then(sendInvoice, ({ input }) => ({ subject: input.invoice, params: {} }))

function createBillingSixb() {
  const host = new SixbHost({
    ontology: [Transaction, Invoice],
    actions: [sendInvoice],
    workflows: [billInvoice],
    ...createTestRuntimeDeps(),
  })
  return { host, sixb: createTestSixb(host) }
}

function validInvoiceInput() {
  return { invoice: { objectTypeId: "Invoice" as const, primaryId: "invoice:1" } }
}

function createSixb() {
  const workflows: readonly WorkflowDefinition[] = [draftInvoice, reviewTransaction]
  const host = new SixbHost({
    ontology: [Transaction, Invoice],
    workflows,
    ...createTestRuntimeDeps(),
  })
  return { host, sixb: createTestSixb(host) }
}

function validInput() {
  return { transaction: { objectTypeId: "Transaction" as const, primaryId: "txn_1" } }
}

async function claimAll(host: { queues: Queues; id: string }) {
  return host.queues.workflows.claim({ projectId: host.id, workerId: "test", limit: 50 })
}

describe("sixb.workflows.request", () => {
  test("queues a run, enqueues a job, and emits workflow.run.queued with the request source", async () => {
    const { host, sixb } = createSixb()
    const source = {
      type: "webhook" as const,
      connectorId: "companycam",
      webhookId: "photo-created",
      deliveryId: "delivery-1",
    }

    const result = await sixb.workflows.request(draftInvoice, { input: validInput(), source })

    expect(result.created).toBe(true)
    expect(result.workflowId).toBe("draft-invoice")
    expect(result.runId).toMatch(/^run_/)
    expect(result.jobId).toBeDefined()

    const run = await host.storage.workflowRuns?.getById({
      projectId: sixb.execution.projectId,
      id: result.runId,
    })
    expect(run?.status).toBe("queued")
    expect(run?.workflowId).toBe("draft-invoice")
    expect(run?.input).toEqual({
      transaction: { objectTypeId: "Transaction", primaryId: "txn_1" },
    })
    // The source is the event's to carry: neither the run nor its execution duplicates it.
    expect(run).not.toHaveProperty("source")
    const execution = run
      ? await host.storage.executions.getById({
          projectId: sixb.execution.projectId,
          id: run.executionId,
        })
      : null
    expect(execution).toMatchObject({
      executor: { type: "primitive", kind: "workflow", runId: result.runId },
      source: { type: "execution", executionId: sixb.execution.id },
      authorizationRef: {
        type: "trustedPrimitive",
        primitive: { kind: "workflow", id: "draft-invoice", runId: result.runId },
      },
    })

    const jobs = await claimAll(host)
    expect(jobs).toHaveLength(1)
    expect(jobs[0]?.job.payload).toEqual({ runId: result.runId })

    const events = await sixb.events.read({ types: ["workflow.run.queued"] })
    expect(events).toHaveLength(1)
    expect(events[0]?.payload).toMatchObject({
      workflowId: "draft-invoice",
      runId: result.runId,
      queuedAt: result.queuedAt,
      jobId: result.jobId,
      source,
    })
  })

  test("marks and reports a run failed when queue dispatch fails", async () => {
    const runtimeDeps = createTestRuntimeDeps()
    runtimeDeps.queues.workflows.enqueue = async () => {
      throw new Error("workflow queue unavailable")
    }
    const reports: string[] = []
    const host = new SixbHost({
      id: "workflow-enqueue-failure",
      ontology: [Transaction, Invoice],
      workflows: [draftInvoice],
      onError(error, context) {
        reports.push(`${context.notificationId}:${error.message}`)
      },
      ...runtimeDeps,
    })
    const sixb = createTestSixb(host)

    await expect(
      sixb.workflows.request(draftInvoice, {
        runId: "run_enqueue_failure",
        input: validInput(),
      })
    ).rejects.toThrow("workflow queue unavailable")

    const run = await host.storage.workflowRuns?.getById({
      projectId: sixb.execution.projectId,
      id: "run_enqueue_failure",
    })
    expect(run).toMatchObject({
      status: "failed",
      error: {
        code: "internal.unexpected",
        message: "An unexpected internal error occurred.",
        retryable: false,
        details: { workflowId: draftInvoice.id, runId: "run_enqueue_failure" },
      },
    })
    await flushSixbErrors(host)
    expect(reports).toEqual([
      `project:workflow-enqueue-failure:run:workflow:run_enqueue_failure:failed:${run?.error?.at}:workflow queue unavailable`,
    ])
  })

  test("rolls back the workflow execution when run persistence fails", async () => {
    const { host, sixb } = createSixb()
    const executions = host.storage.executions
    const workflowRuns = host.storage.workflowRuns!
    const transaction = host.storage.transaction.bind(host.storage)
    let childExecutionId: string | undefined
    host.storage.transaction = (run, options) => {
      return transaction(async (tx) => {
        await run(tx)
        const queued = await tx.workflowRuns?.getById({
          projectId: sixb.execution.projectId,
          id: "run_storage_failure",
        })
        childExecutionId = queued?.executionId
        throw new WorkflowRunError("workflow storage unavailable")
      }, options)
    }

    await expect(
      sixb.workflows.request(draftInvoice, {
        runId: "run_storage_failure",
        input: validInput(),
      })
    ).rejects.toThrow("workflow storage unavailable")

    expect(childExecutionId).toBeDefined()
    expect(
      await executions.getById({ projectId: sixb.execution.projectId, id: sixb.execution.id })
    ).not.toBeNull()
    expect(
      childExecutionId
        ? await executions.getById({
            projectId: sixb.execution.projectId,
            id: childExecutionId,
          })
        : null
    ).toBeNull()
    expect(
      await workflowRuns.getById({
        projectId: sixb.execution.projectId,
        id: "run_storage_failure",
      })
    ).toBeNull()
  })

  test("rejects invalid input before any storage or queue write", async () => {
    const { host, sixb } = createSixb()

    for (const input of [{}, { ...validInput(), bogus: true }]) {
      await expect(
        sixb.workflows.requestById({ workflowId: "draft-invoice", runId: "run_fixed", input })
      ).rejects.toBeInstanceOf(WorkflowValidationError)
    }

    const run = await host.storage.workflowRuns?.getById({
      projectId: sixb.execution.projectId,
      id: "run_fixed",
    })
    expect(run).toBeNull()
    expect(await claimAll(host)).toHaveLength(0)
    expect(await sixb.events.read({ types: ["workflow.run.queued"] })).toHaveLength(0)
  })

  // A branch answers a request's decision: `simulated-writebacks.branch.ts` in the workflow
  // worker's tests. Guard check: drop the `!branch` refusal in `admitWorkflowSimulation`
  // (`workflows/simulation.ts`): the run is queued with its decision.
  test("refuses in production a request that decides its writebacks, and queues nothing", async () => {
    const { host, sixb } = createBillingSixb()

    const error = await sixb.workflows
      .request(billInvoice, {
        runId: "run_fixed",
        input: validInvoiceInput(),
        simulate: { sendInvoice: { fail: "No invoice" } },
      })
      .catch((caught: unknown) => caught)

    expect(isSixbError(error) && error.code).toBe("action.simulated_in_production")
    expect((error as Error).message).toBe(
      "[Sixb] Workflow 'bill-invoice': production calls its actions' writebacks, so a request " +
        "cannot simulate them. Simulate them on a branch."
    )
    expect(await host.storage.workflowRuns?.getById({ projectId: host.id, id: "run_fixed" })).toBe(
      null
    )
    expect(await claimAll(host)).toHaveLength(0)
  })

  // Guard check: keep `false` in production in `normalizeWorkflowSimulation`: the request is
  // refused as if it simulated the step.
  test("ignores in production a step asked to run for real, which production does anyway", async () => {
    const { host, sixb } = createBillingSixb()

    const requested = await sixb.workflows.request(billInvoice, {
      runId: "run_real",
      input: validInvoiceInput(),
      simulate: { sendInvoice: false },
    })

    expect(requested.created).toBe(true)
    const run = await host.storage.workflowRuns?.getById({ projectId: host.id, id: "run_real" })
    expect(run !== null && run !== undefined && !("simulate" in run)).toBe(true)
  })

  // Guard check: read `simulate[stepKey]` in `decisionOf` (`workflows/simulation.ts`): a step keyed
  // `constructor` gets `Object`, which its action request then refuses.
  test("gives a step only what the request decided for it", () => {
    const simulate = { sendInvoice: { fail: "No" } }

    expect(actionStepSimulation(simulate, "sendInvoice")).toEqual({ fail: "No" })
    expect(actionStepSimulation(simulate, "constructor")).toBeUndefined()
    expect(childStepSimulation(simulate, "valueOf")).toBeUndefined()
  })

  test("throws for an unknown workflow", async () => {
    const { sixb } = createSixb()

    await expect(sixb.workflows.requestById({ workflowId: "missing", input: {} })).rejects.toThrow(
      "[Sixb] Unknown workflow 'missing'"
    )
  })

  test("deterministic runId returns the existing run without enqueuing twice", async () => {
    const { host, sixb } = createSixb()

    const first = await sixb.workflows.request(draftInvoice, {
      runId: "run_dedupe",
      input: validInput(),
    })
    const second = await sixb.workflows.request(draftInvoice, {
      runId: "run_dedupe",
      input: validInput(),
    })

    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    expect(second.runId).toBe("run_dedupe")
    expect(second.queuedAt).toBe(first.queuedAt)
    expect(second.jobId).toBeUndefined()

    expect(await claimAll(host)).toHaveLength(1)
    expect(await sixb.events.read({ types: ["workflow.run.queued"] })).toHaveLength(1)
  })

  test("deterministic runId throws when reused for a different workflow", async () => {
    const { sixb } = createSixb()

    await sixb.workflows.request(draftInvoice, { runId: "run_shared", input: validInput() })

    await expect(
      sixb.workflows.requestById({
        workflowId: "review-transaction",
        runId: "run_shared",
        input: validInput(),
      })
    ).rejects.toThrow("already exists with a different request payload")
  })

  test("snapshots durable service-account groups from request authority", async () => {
    const { host } = createSixb()
    const auth = host.storage.auth
    if (!auth) throw new Error("Test requires auth storage")
    const principal = { type: "serviceAccount", id: "svc_scheduler" } as const
    await auth.serviceAccounts.create({
      id: principal.id,
      projectId: host.id,
      name: "Workflow scheduler",
    })
    for (const groupId of ["operations", "finance"]) {
      await auth.serviceAccountGroupMemberships.upsert({
        projectId: host.id,
        serviceAccountId: principal.id,
        groupId,
        source: "manual",
      })
    }
    const authorization: AuthorizationContext = {
      principal,
      groupIds: ["operations"],
      roleIds: [],
      grants: {
        ...emptyGrantIndex(),
        "run:workflow": new Set([draftInvoice.id]),
      },
    }
    const sixb = createTestSixb(host, { authorization })

    const result = await sixb.workflows.request(draftInvoice, {
      input: validInput(),
    })

    const run = await host.storage.workflowRuns?.getById({
      projectId: host.id,
      id: result.runId,
    })
    expect(run).toBeDefined()
    await expect(
      host.storage.executions.getById({ projectId: host.id, id: run?.executionId ?? "" })
    ).resolves.toMatchObject({
      requestedBy: principal,
      requesterGroupIds: ["finance", "operations"],
    })
  })

  test("throws a clear error when workflow run storage is not configured", async () => {
    const runtimeDeps = createTestRuntimeDeps()
    Object.defineProperty(runtimeDeps.storage, "workflowRuns", { value: undefined })
    const host = new SixbHost({
      ontology: [Transaction, Invoice],
      workflows: [draftInvoice],
      ...runtimeDeps,
    })
    const sixb = createTestSixb(host)

    await expect(sixb.workflows.request(draftInvoice, { input: validInput() })).rejects.toThrow(
      "[Sixb] Workflow run storage is not configured."
    )
  })
})

describe("automatic workflow dispatch", () => {
  // Revert automatic publication recovery in run-dispatch.ts: replay leaves no job.
  test.each([
    false,
    true,
  ])("recovers queued publication (reply lost after enqueue: %s)", async (accepted) => {
    const { host } = createSixb()
    const dispatcher = new WorkflowRunDispatcher(host)
    const enqueue = host.queues.workflows.enqueue.bind(host.queues.workflows)
    let attempts = 0
    host.queues.workflows.enqueue = async (params) => {
      if (++attempts === 1) {
        if (accepted) await enqueue(params)
        throw new Error("queue unavailable")
      }
      return enqueue(params)
    }
    const input = {
      workflowId: draftInvoice.id,
      runId: "retry-publication",
      input: validInput(),
      scheduleId: "daily",
      source: { type: "event" as const, eventId: "event-retry" },
      correlationId: "retry",
    }
    await expect(dispatcher.dispatch(input)).rejects.toThrow("queue unavailable")
    const before = await host.storage.workflowRuns!.getById({ projectId: host.id, id: input.runId })
    await dispatcher.dispatch(input)
    await dispatcher.dispatch(input)
    const after = await host.storage.workflowRuns!.getById({ projectId: host.id, id: input.runId })
    expect(before?.executionId).toBe(after?.executionId)
    expect(after?.status).toBe("queued")
    expect(await claimAll(host)).toHaveLength(1)
  })

  // Pipelines and Syncs join a waiting run; a workflow run carries its own trigger's input.
  test("queues a run per trigger while an earlier run waits", async () => {
    const { host } = createSixb()
    const dispatcher = new WorkflowRunDispatcher(host)
    const dispatch = (eventId: string) =>
      dispatcher.dispatch({
        workflowId: draftInvoice.id,
        runId: `workflow:draft-invoice:schedule:on-update:event:${eventId}`,
        input: validInput(),
        scheduleId: "on-update",
        source: { type: "event", eventId },
        correlationId: eventId,
      })

    expect(await dispatch("event-1")).toMatchObject({ created: true })
    expect(await dispatch("event-2")).toMatchObject({ created: true })
    expect(await claimAll(host)).toHaveLength(2)
  })

  test("persists an honest root execution before publishing the job, and deduplicates replay", async () => {
    const { host } = createSixb()
    const dispatcher = new WorkflowRunDispatcher(host)
    const input = {
      workflowId: draftInvoice.id,
      runId: "workflow:draft-invoice:schedule:on-update:event:event-2",
      input: validInput(),
      scheduleId: "on-update",
      source: { type: "event" as const, eventId: "event-2" },
      correlationId: "upstream-correlation",
      metadata: { sourceEventId: "event-2" },
    }

    const first = await dispatcher.dispatch(input)
    const second = await dispatcher.dispatch(input)

    expect(first.created).toBe(true)
    expect(second.created).toBe(false)
    const run = await host.storage.workflowRuns?.getById({ projectId: host.id, id: input.runId })
    const execution = run
      ? await host.storage.executions.getById({ projectId: host.id, id: run.executionId })
      : null
    expect(execution).toMatchObject({
      projectId: host.id,
      executor: { type: "primitive", kind: "workflow", runId: input.runId },
      source: { type: "event", eventId: "event-2" },
      correlationId: "upstream-correlation",
      authorizationRef: {
        type: "trustedPrimitive",
        primitive: { kind: "workflow", id: draftInvoice.id, runId: input.runId },
      },
    })
    expect(execution?.requestedBy).toBeUndefined()
    const claimed = await claimAll(host)
    expect(claimed).toHaveLength(1)
    expect(claimed[0]?.job).toMatchObject({
      id: input.runId,
      payload: { runId: input.runId },
      metadata: { sourceEventId: "event-2" },
    })
    const [queuedEvent] = await host.events.read({ types: ["workflow.run.queued"] })
    expect(
      queuedEvent && "correlationId" in queuedEvent ? queuedEvent.correlationId : undefined
    ).toBe("upstream-correlation")
    await expect(
      dispatcher.dispatch({ ...input, correlationId: "different-correlation" })
    ).rejects.toThrow("already exists with different automatic provenance")
  })
})
