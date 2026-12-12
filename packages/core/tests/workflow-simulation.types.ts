import {
  type ActionSimulationOf,
  defineAction,
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  prop,
  ref,
  type Sixb,
  type WorkflowSimulationOf,
} from "../src"

// What a workflow run's request may decide for its steps' writebacks: the action steps with a
// writeback, by key, and the child steps whose workflow has one.

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const Invoice = defineObjectType({
  id: "Invoice",
  name: "Invoice",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const sendInvoice = defineAction("sendInvoice")
  .on(Invoice)
  .params({})
  .writeback(async () => ({ externalId: "qb_1" as string }))
  .edits(() => {})

const emailCustomer = defineAction("email-customer")
  .on(Invoice)
  .params({})
  .writeback(async () => ({ messageId: "m_1" as string }))
  .edits(() => {})

/** No writeback: nothing to decide. */
const archiveInvoice = defineAction("archiveInvoice")
  .on(Invoice)
  .params({})
  .edits(() => {})

const check = defineWorkflowStep("check")
  .input({ invoice: ref(Invoice) })
  .output({ invoice: ref(Invoice) })
  .run(({ input }) => ({ invoice: input.invoice }))

const remind = defineWorkflow("remind")
  .input({ invoice: ref(Invoice) })
  .then(emailCustomer, ({ input }) => ({ subject: input.invoice, params: {} }))

const archive = defineWorkflow("archive")
  .input({ invoice: ref(Invoice) })
  .then(archiveInvoice, ({ input }) => ({ subject: input.invoice, params: {} }))

const billInvoice = defineWorkflow("bill-invoice")
  .input({ invoice: ref(Invoice) })
  .then(check)
  .then(sendInvoice, ({ input }) => ({ subject: input.invoice, params: {} }))
  .then(archiveInvoice, ({ input }) => ({ subject: input.invoice, params: {} }))
  .then(remind, ({ input }) => ({ invoice: input.invoice }))
  .then(archive, ({ input }) => ({ invoice: input.invoice }))
  .forEach(remind, ({ input }) => [{ invoice: input.invoice }])

// Guard check: map every node in `WorkflowSimulationOf` (`workflows/types.ts`), not only those
// `SimulatedStepKey` keeps: `check`, `archiveInvoice` and `archive` appear.
type _Steps = Expect<
  Equal<
    WorkflowSimulationOf<typeof billInvoice>,
    {
      readonly sendInvoice?: ActionSimulationOf<typeof sendInvoice>
      readonly remind?: { readonly emailCustomer?: ActionSimulationOf<typeof emailCustomer> }
    }
  >
>

declare const sixb: Sixb
const invoice = { objectTypeId: "Invoice" as const, primaryId: "inv-1" }

void sixb.workflows.request(billInvoice, {
  input: { invoice },
  simulate: {
    sendInvoice: { writeback: { externalId: "qb_9" } },
    remind: { emailCustomer: { fail: "Mailbox full" } },
  },
})

void sixb.workflows.request(billInvoice, {
  input: { invoice },
  // @ts-expect-error `check` is a step, which calls no writeback.
  simulate: { check: { writeback: {} } },
})

void sixb.workflows.request(billInvoice, {
  input: { invoice },
  // @ts-expect-error the reply is the writeback's own.
  simulate: { sendInvoice: { writeback: { messageId: "m_1" } } },
})

void sixb.workflows.request(billInvoice, {
  input: { invoice },
  // @ts-expect-error a decision names a reply or a failure, not both.
  simulate: { sendInvoice: { writeback: { externalId: "qb_9" }, fail: "No" } },
})
