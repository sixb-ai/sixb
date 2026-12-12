import { describe, expect, test } from "bun:test"
import {
  type AuthorizationContext,
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  prop,
  ref,
  SixbHost,
  type WorkflowDefinition,
  WorkflowValidationError,
} from "../src"
import { emptyGrantIndex } from "../src/authorization"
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

async function queuedRuns(host: Pick<SixbHost, "id" | "storage">) {
  const { runs } = await host.storage.workflowRuns!.list({
    projectId: host.id,
    statuses: ["queued"],
  })
  return runs
}

describe("sixb.workflows.request", () => {
  test("queues a run and emits workflow.run.queued with the request source", async () => {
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

    const events = await sixb.events.read({ types: ["workflow.run.queued"] })
    expect(events).toHaveLength(1)
    expect(events[0]?.payload).toMatchObject({
      workflowId: "draft-invoice",
      runId: result.runId,
      queuedAt: result.queuedAt,
      source,
    })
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

  test("rejects invalid input before any storage write", async () => {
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
    expect(await queuedRuns(host)).toHaveLength(0)
    expect(await sixb.events.read({ types: ["workflow.run.queued"] })).toHaveLength(0)
  })

  // A branch answers a request's decision: `simulated-writebacks.branch.ts` in the workflow
  // worker's tests. Guard check: drop the `!branch` refusal in `admitWorkflowSimulation`
  // (`workflows/simulation.ts`): the request is refused for its unknown step instead.
  test("refuses in production a request that decides its writebacks, and queues nothing", async () => {
    const { host, sixb } = createSixb()

    const error = await sixb.workflows
      .requestById({
        workflowId: "draft-invoice",
        runId: "run_fixed",
        input: validInput(),
        simulate: { findBestInvoice: { fail: "No invoice" } },
      })
      .catch((caught: unknown) => caught)

    expect(isSixbError(error) && error.code).toBe("action.simulated_in_production")
    expect((error as Error).message).toBe(
      "[Sixb] Workflow 'draft-invoice': production calls its actions' writebacks, so a request " +
        "cannot simulate them. Simulate them on a branch."
    )
    expect(await host.storage.workflowRuns?.getById({ projectId: host.id, id: "run_fixed" })).toBe(
      null
    )
    expect(await queuedRuns(host)).toHaveLength(0)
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

  test("deterministic runId returns the existing run without queueing twice", async () => {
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

    expect(await queuedRuns(host)).toHaveLength(1)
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
    expect(await queuedRuns(host)).toHaveLength(2)
  })

  test("persists an honest root execution with its run, and deduplicates replay", async () => {
    const { host } = createSixb()
    const dispatcher = new WorkflowRunDispatcher(host)
    const input = {
      workflowId: draftInvoice.id,
      runId: "workflow:draft-invoice:schedule:on-update:event:event-2",
      input: validInput(),
      scheduleId: "on-update",
      source: { type: "event" as const, eventId: "event-2" },
      correlationId: "upstream-correlation",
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
    expect((await queuedRuns(host)).map((queued) => queued.id)).toEqual([input.runId])
    const [queuedEvent] = await host.events.read({ types: ["workflow.run.queued"] })
    expect(
      queuedEvent && "correlationId" in queuedEvent ? queuedEvent.correlationId : undefined
    ).toBe("upstream-correlation")
    await expect(
      dispatcher.dispatch({ ...input, correlationId: "different-correlation" })
    ).rejects.toThrow("already exists with different automatic provenance")
  })
})
