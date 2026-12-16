import { afterEach, describe, expect, test } from "bun:test"
import {
  defineAction,
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  InMemoryBlobStorage,
  InMemoryBroker,
  InMemoryLakeStorage,
  InMemoryStorage,
  prop,
  ref,
  type SixbErrorHandler,
  SixbHost,
  type WorkflowDefinition,
  WorkflowValidationError,
} from "@sixb/core"
import type { ActionRunRecord, WorkflowRunRecord } from "@sixb/core/storage"
import { createTestSixb } from "@sixb/core/testing"
import { onBranch } from "../../../core/tests/helpers/branchable"
import { WorkflowWorker } from "../../src"

// What a run's request decides for the writebacks of its steps' actions, on a branch, in a process
// on it as production starts one: `tests/on-branch.test.ts` runs this file.

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("externalId", "string"),
    prop("reminder", "string"),
  ],
})

const calls = { writebacks: 0 }

/** Its writeback would create the invoice in an accounting system; its simulation answers. */
const sendInvoice = defineAction("sendInvoice")
  .on(Invoice)
  .params({})
  .writeback(async () => {
    calls.writebacks += 1
    return { externalId: "qb_live" as string }
  })
  .simulate(({ simulated }) => ({ externalId: simulated.id("inv") }))
  .edits(({ objects, subject, writeback }) => {
    objects(Invoice).byId(subject.primaryId).update({ externalId: writeback.externalId })
  })

/** Its writeback would email the customer: a run's request decides its reply over `.simulate()`'s. */
const emailCustomer = defineAction("emailCustomer")
  .on(Invoice)
  .params({})
  .writeback(async () => {
    calls.writebacks += 1
    return { messageId: "m_live" as string }
  })
  .simulate(({ simulated }) => ({ messageId: simulated.id("msg") }))
  .edits(({ objects, subject, writeback }) => {
    objects(Invoice).byId(subject.primaryId).update({ reminder: writeback.messageId })
  })

const remind = defineWorkflow("remind")
  .input({ invoice: ref(Invoice) })
  .then(emailCustomer, ({ input }) => ({ subject: input.invoice, params: {} }))

const billInvoice = defineWorkflow("bill-invoice")
  .input({ invoice: ref(Invoice) })
  .then(sendInvoice, ({ input }) => ({ subject: input.invoice, params: {} }))
  .then(remind, ({ input }) => ({ invoice: input.invoice }))

const invoice = { objectTypeId: "Invoice" as const, primaryId: "inv-1" }

const workers: WorkflowWorker[] = []

afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.stop()
  calls.writebacks = 0
})

async function branchHost(
  workflows: readonly WorkflowDefinition[] = [billInvoice, remind],
  onError: SixbErrorHandler = () => {}
) {
  const host = new SixbHost(
    await onBranch({
      id: "workflow-simulations",
      ontology: [Invoice],
      broker: new InMemoryBroker(),
      storage: new InMemoryStorage(),
      lakeStorage: new InMemoryLakeStorage(),
      blobStorage: new InMemoryBlobStorage(),
      actions: [sendInvoice, emailCustomer],
      workflows,
      onError,
    })
  )
  expect(host.branch).not.toBeNull()

  const sixb = createTestSixb(host)
  await sixb.objects(Invoice).upsert({ properties: { id: "inv-1" } })
  return { host, sixb }
}

async function start(host: SixbHost): Promise<void> {
  const worker = new WorkflowWorker(host, { concurrency: 4 })
  workers.push(worker)
  await worker.start()
}

/** The run once it has ended: the test waits on what the run announces, never on the clock. */
async function ended(host: SixbHost, runId: string): Promise<WorkflowRunRecord> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const stop = await host.events.subscribe(
    { from: "earliest", types: ["workflow.run.finished"] },
    (events) => {
      const finished = (event: (typeof events)[number]) =>
        event.type === "workflow.run.finished" && event.payload.runId === runId
      if (events.some(finished)) resolve()
    }
  )
  await promise.finally(stop)

  const run = await host.storage.workflowRuns?.getById({ projectId: host.id, id: runId })
  if (!run) throw new Error(`[Test] Run '${runId}' ended but is gone.`)
  return run
}

async function actionRun(host: SixbHost, actionId: string): Promise<ActionRunRecord> {
  const { runs } = await host.storage.actionRuns!.list({ projectId: host.id, actionId })
  const [run] = runs
  if (!run) throw new Error(`[Test] No run of '${actionId}'.`)
  return run
}

describe("a workflow run whose request decides its writebacks on a branch", () => {
  // Guard check: drop `simulate` from the action request in `action-node-executor.ts`: the
  // accounting reply is `.simulate()`'s, and so is the child's.
  // Drop the `children` mapping in `runChildren` (`execution/children.ts`): the child run stores
  // no decision, and its step answers with `.simulate()`.
  test("answers each step's writeback as decided, a child's step through its own", async () => {
    const { host, sixb } = await branchHost()
    await start(host)

    const requested = await sixb.workflows.request(billInvoice, {
      input: { invoice },
      simulate: {
        sendInvoice: { writeback: { externalId: "qb_9" } },
        remind: { emailCustomer: { writeback: { messageId: "m_1" } } },
      },
    })
    const run = await ended(host, requested.runId)

    expect(run.status).toBe("succeeded")
    expect(calls.writebacks).toBe(0)
    expect((await sixb.objects(Invoice).get("inv-1"))?.properties).toMatchObject({
      externalId: "qb_9",
      reminder: "m_1",
    })

    expect((await actionRun(host, "sendInvoice")).writeback).toMatchObject({
      status: "simulated",
      source: "request",
      result: { externalId: "qb_9" },
    })
    expect((await actionRun(host, "emailCustomer")).writeback).toMatchObject({
      status: "simulated",
      source: "request",
      result: { messageId: "m_1" },
    })

    const { runs: children } = await host.storage.workflowRuns!.list({
      projectId: host.id,
      parentRunId: run.id,
    })
    expect(children.map((child) => child.simulate)).toEqual([
      { emailCustomer: { writeback: { messageId: "m_1" } } },
    ])
  })

  test("leaves a step it does not decide to its action's .simulate()", async () => {
    const { host, sixb } = await branchHost()
    await start(host)

    const requested = await sixb.workflows.request(billInvoice, {
      input: { invoice },
      simulate: { remind: { emailCustomer: { writeback: { messageId: "m_1" } } } },
    })

    expect((await ended(host, requested.runId)).status).toBe("succeeded")
    expect((await actionRun(host, "sendInvoice")).writeback).toMatchObject({
      status: "simulated",
      source: "declared",
    })
  })

  // Guard check: drop `simulate` from the resume job in `worker.ts`: the run, resumed once its
  // child ends, answers the next step with `.simulate()`.
  test("still decides in the run resumed after its child", async () => {
    const remindThenBill = defineWorkflow("remind-then-bill")
      .input({ invoice: ref(Invoice) })
      .then(remind, ({ input }) => ({ invoice: input.invoice }))
      .then(sendInvoice, ({ input }) => ({ subject: input.invoice, params: {} }))
    const { host, sixb } = await branchHost([remindThenBill, remind])
    await start(host)

    const requested = await sixb.workflows.request(remindThenBill, {
      input: { invoice },
      simulate: {
        remind: { emailCustomer: { writeback: { messageId: "m_1" } } },
        sendInvoice: { writeback: { externalId: "qb_9" } },
      },
    })
    expect((await ended(host, requested.runId)).status).toBe("succeeded")

    expect((await actionRun(host, "sendInvoice")).writeback).toMatchObject({
      source: "request",
      result: { externalId: "qb_9" },
    })
  })

  test("fails a step whose writeback it fails, and the run with it", async () => {
    const { host, sixb } = await branchHost()
    await start(host)

    const requested = await sixb.workflows.request(billInvoice, {
      input: { invoice },
      simulate: { sendInvoice: { fail: "Customer not found" } },
    })
    const run = await ended(host, requested.runId)

    expect(run.status).toBe("failed")
    const failed = await actionRun(host, "sendInvoice")
    expect(failed.status).toBe("failed")
    expect(failed.error?.message).toContain("Simulated writeback failure: Customer not found")
    expect((await sixb.objects(Invoice).get("inv-1"))?.properties.externalId).toBeUndefined()
  })

  // Guard check: drop the `isRequestedRunFailure` return in `WorkflowWorker.reportFailedRun`: each
  // run the requests failed reaches `onError`. Drop the mark in `action-node-executor.ts`: the runs
  // whose own step failed do. Drop the mark in `childFailed` (`execution/children.ts`): the two
  // parents do.
  test("reports none of the failures it asked for to onError, a child's included", async () => {
    const remindTwice = defineWorkflow("remind-twice")
      .input({ invoice: ref(Invoice) })
      .forEach(remind, ({ input }) => [{ invoice: input.invoice }, { invoice: input.invoice }])
    const breaks = defineWorkflowStep("breaks", { retry: { attempts: 1 } })
      .input({})
      .output({})
      .run(() => {
        throw new Error("[Test] The ledger is down.")
      })
    const broken = defineWorkflow("broken").input({}).then(breaks)

    const reported: string[] = []
    const brokenReported = Promise.withResolvers<void>()
    const { host, sixb } = await branchHost(
      [billInvoice, remind, remindTwice, broken],
      (_error, context) => {
        if (context.type !== "run.failed") return
        reported.push(context.run.runId)
        if (context.runKind === "workflow" && context.run.workflowId === "broken") {
          brokenReported.resolve()
        }
      }
    )
    await start(host)

    const asked = [
      await sixb.workflows.request(billInvoice, {
        input: { invoice },
        simulate: { sendInvoice: { fail: "Customer not found" } },
      }),
      await sixb.workflows.request(billInvoice, {
        input: { invoice },
        simulate: {
          sendInvoice: { writeback: { externalId: "qb_9" } },
          remind: { emailCustomer: { fail: "Mailbox full" } },
        },
      }),
      await sixb.workflows.request(remindTwice, {
        input: { invoice },
        simulate: { remind: { emailCustomer: { fail: "Mailbox full" } } },
      }),
    ]
    for (const { runId } of asked) expect((await ended(host, runId)).status).toBe("failed")

    // A failure nobody asked for is still reported, after the ones asked for ended: the first
    // report is the one that proves the others were never made.
    const real = await sixb.workflows.request(broken, { input: {} })
    expect((await ended(host, real.runId)).status).toBe("failed")
    await brokenReported.promise

    expect(reported).toEqual([real.runId])
  })

  test("refuses a decision the workflow cannot take, and queues nothing", async () => {
    const { host, sixb } = await branchHost()
    const refused = async (simulate: unknown) => {
      const error = await sixb.workflows
        .request(billInvoice, { input: { invoice }, simulate: simulate as never })
        .catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(WorkflowValidationError)
      return (error as Error).message
    }

    expect(await refused({ shipInvoice: { writeback: {} } })).toContain(
      "Workflow 'bill-invoice' has no step 'shipInvoice'"
    )
    expect(await refused({ remind: { writeback: {} } })).toContain(
      "Workflow 'bill-invoice.remind' has no step 'writeback'"
    )
    expect(await refused({ sendInvoice: { writeback: {}, fail: "No" } })).toContain(
      "bill-invoice.sendInvoice"
    )
    expect(await refused({ sendInvoice: { fail: " " } })).toContain("bill-invoice.sendInvoice")

    const { runs } = await host.storage.workflowRuns!.list({ projectId: host.id })
    expect(runs).toEqual([])
  })

  test("is part of the request: a run id repeated with another decision is refused", async () => {
    const { sixb } = await branchHost()
    const simulate = { sendInvoice: { writeback: { externalId: "qb_9" } } }

    const first = await sixb.workflows.request(billInvoice, {
      input: { invoice },
      runId: "run-1",
      simulate,
    })
    const again = await sixb.workflows.request(billInvoice, {
      input: { invoice },
      runId: "run-1",
      simulate,
    })
    expect(again).toMatchObject({ runId: first.runId, created: false })

    for (const other of [{ sendInvoice: { fail: "No" } }, undefined]) {
      const error = await sixb.workflows
        .request(billInvoice, { input: { invoice }, runId: "run-1", simulate: other })
        .catch((caught: unknown) => caught)
      expect((error as Error).message).toContain("already exists with a different request")
    }
  })

  // Guard check: let `joins` in `persistWorkflowRun` (`workflows/run-dispatch.ts`) ignore
  // `request.simulate`: the decided request joins the queued run and runs as it was requested.
  test("joins no queued run, and no request joins it", async () => {
    const coalesced = defineWorkflow("bill-pending")
      .input({ invoice: ref(Invoice) })
      .concurrency({ key: () => "everything", join: true })
      .then(sendInvoice, ({ input }) => ({ subject: input.invoice, params: {} }))
    const { sixb } = await branchHost([coalesced])

    const first = await sixb.workflows.request(coalesced, { input: { invoice } })
    const decided = await sixb.workflows.request(coalesced, {
      input: { invoice },
      simulate: { sendInvoice: { fail: "Customer not found" } },
    })
    const joining = await sixb.workflows.request(coalesced, { input: { invoice } })

    expect(decided.created).toBe(true)
    expect(decided.runId).not.toBe(first.runId)
    expect(joining).toMatchObject({ runId: first.runId, created: false })
  })
})
