import {
  defineAction,
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  type ObjectRef,
  param,
  prop,
  ref,
  stringEnum,
} from "../src"

// How a condition types what comes after it: a step that may have been skipped reads as
// `Output | undefined`, and the node after it gets either output.

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const loadThread = defineWorkflowStep("load-thread")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), decided: "boolean", messages: "integer" })
  .run(({ input }) => ({ thread: input.thread, decided: false, messages: 3 }))

const classify = defineWorkflowStep("classify")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), kind: stringEnum(["invoice", "quote", "other"]) })
  .run(({ input }) => ({ thread: input.thread, kind: "invoice" as const }))

const recordInvoice = defineWorkflowStep("record-invoice")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), invoiceId: "string" })
  .run(({ input }) => ({ thread: input.thread, invoiceId: "inv-1" }))

/** Takes what only `recordInvoice` returns. */
const sendReceipt = defineWorkflowStep("send-receipt")
  .input({ invoiceId: "string" })
  .output({ sent: "boolean" })
  .run(() => ({ sent: true }))

/** Takes what both `classify` and `recordInvoice` return. */
const notify = defineWorkflowStep("notify")
  .input({ thread: ref(EmailThread) })
  .output({ notified: "boolean" })
  .run(() => ({ notified: true }))

const fileInvoice = defineAction("file-invoice")
  .params({ thread: param("string") })
  .edits(() => {})

/** Takes what only `recordInvoice` returns, as `sendReceipt` does. */
const fileReceipt = defineAction("file-receipt")
  .params({ invoiceId: param("string") })
  .edits(() => {})

const classified = defineWorkflow("classify-thread")
  .input({ thread: ref(EmailThread), priority: "integer" })
  .then(loadThread)
  .then(classify)

// Fields are typed from the step's output: an enum's values, numbers in order, references present.
classified.if(({ steps, input, all }) =>
  all(
    steps.classify.p.kind.eq("quote"),
    input.p.priority.gt(2),
    steps.classify.p.thread.isPresent()
  )
)
// @ts-expect-error "invoce" is not one of the kinds
classified.if(({ steps }) => steps.classify.p.kind.eq("invoce"))
// @ts-expect-error a string enum has no order
classified.if(({ steps }) => steps.classify.p.kind.gt(1))
// @ts-expect-error a reference has no value to compare
classified.if(({ steps }) => steps.classify.p.thread.eq("thread-417"))
// @ts-expect-error a condition reads the nodes before it only
classified.if(({ steps }) => steps.recordInvoice.p.invoiceId.isPresent())
// @ts-expect-error the input declares no `amount`
classified.if(({ input }) => input.p.amount.gt(500))

const invoiced = classified
  .if(({ steps }) => steps.classify.p.kind.eq("invoice"))
  .then(recordInvoice)

// After it, the step's output may be missing, and a mapper has to say what it does then.
invoiced.then(sendReceipt, ({ steps }) => {
  type Recorded = typeof steps.recordInvoice
  type _recorded = Expect<
    Equal<Recorded, { thread: ObjectRef<"EmailThread">; invoiceId: string } | undefined>
  >
  type _classified = Expect<
    Equal<
      typeof steps.classify,
      { thread: ObjectRef<"EmailThread">; kind: "invoice" | "quote" | "other" }
    >
  >

  // @ts-expect-error the step may have been skipped
  steps.recordInvoice.invoiceId

  return { invoiceId: steps.recordInvoice?.invoiceId ?? "none" }
})

// The next node gets the output of the last node that ran: one both fit needs no mapper.
invoiced.then(notify)
// @ts-expect-error classify's output, when the invoice was skipped, has no invoiceId
invoiced.then(sendReceipt)
// The same for an action: without a mapper, the run would call it without its params.
// Removal proof: compare `TCurrent` bare in `DirectActionDataflowGuard` and this compiles.
// @ts-expect-error classify's output, when the invoice was skipped, has no invoiceId
invoiced.then(fileReceipt)
invoiced.then(fileReceipt, ({ steps }) => ({
  params: { invoiceId: steps.recordInvoice?.invoiceId ?? "none" },
}))

// An action or a sleep on a condition changes nothing the next node reads.
classified
  .if(({ steps }) => steps.classify.p.kind.eq("invoice"))
  .then(fileInvoice, ({ steps }) => ({ params: { thread: steps.classify.thread.primaryId } }))
  .if(({ steps }) => steps.classify.p.kind.eq("quote"))
  .sleep(60_000)
  .then(recordInvoice)

// A field of a step that may have been skipped is still a condition's to read: it is missing then.
invoiced.if(({ steps }) => steps.recordInvoice.p.invoiceId.isMissing()).then(notify)

// Without `.output()`, `.endIf()` ends with the current output, and takes no mapper.
classified.endIf(({ steps }) => steps.loadThread.p.decided.eq(true))
classified.endIf(
  ({ steps }) => steps.loadThread.p.decided.eq(true),
  // @ts-expect-error the workflow declares no output
  () => ({ kind: "decided" })
)

// With `.output()`, the mapper returns it; without one, the current output must fit it.
const declared = defineWorkflow("classify-thread")
  .input({ thread: ref(EmailThread) })
  .output({ kind: stringEnum(["invoice", "quote", "other", "decided"]) })
  .then(loadThread)

declared.endIf(
  ({ steps }) => steps.loadThread.p.decided.eq(true),
  () => ({ kind: "decided" as const })
)
declared.endIf(
  ({ steps }) => steps.loadThread.p.decided.eq(true),
  // @ts-expect-error "closed" is not one of the declared kinds
  () => ({ kind: "closed" as const })
)
// @ts-expect-error loadThread's output has no `kind`
declared.endIf(({ steps }) => steps.loadThread.p.decided.eq(true))
declared
  .then(classify)
  .endIf(({ steps }) => steps.classify.p.kind.eq("other"))
  .then(recordInvoice)

// A date or a time is recorded as it was given: a condition only checks it is there.
const received = defineWorkflowStep("received")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), at: "timestamp" })
  .run(({ input }) => ({ thread: input.thread, at: new Date() }))
const receivedChain = classified.then(received)
receivedChain.if(({ steps }) => steps.received.p.at.isPresent())
// @ts-expect-error a time has no value a condition compares with
receivedChain.if(({ steps }) => steps.received.p.at.eq("2026-11-29T09:00:00.000Z"))

// The first node can run on a condition too, read from the input alone.
const guarded = defineWorkflow("guarded")
  .input({ thread: ref(EmailThread), priority: "integer" })
  .endIf(({ input }) => input.p.priority.lt(0))
  .if(({ input }) => input.p.priority.gte(2))
  .then(loadThread)
guarded.then(classify, ({ steps, input }) => {
  type _loaded = Expect<
    Equal<
      typeof steps.loadThread,
      { thread: ObjectRef<"EmailThread">; decided: boolean; messages: number } | undefined
    >
  >
  return { thread: steps.loadThread?.thread ?? input.thread }
})
defineWorkflow("guarded")
  .input({ thread: ref(EmailThread) })
  // @ts-expect-error nothing has run yet: steps is empty
  .if(({ steps }) => steps.loadThread.p.decided.eq(true))
