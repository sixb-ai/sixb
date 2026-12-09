import { describe, expect, test } from "bun:test"
import {
  decimal,
  defineAction,
  defineAgentStep,
  defineObjectType,
  defineValueType,
  defineWorkflow,
  defineWorkflowStep,
  integerEnum,
  param,
  prop,
  ref,
  type SchemaOrRef,
  stringEnum,
  valueTypeRef,
  type WorkflowDefinition,
  WorkflowDefinitionError,
} from "../src"
import {
  evaluateWorkflowCondition,
  validateWorkflowDefinition,
  workflowConditionShape,
} from "../src/workflows"

// The mailroom of the spec: each email thread is loaded, ends the run when it was decided, and is
// classified; an invoice is recorded, a quote handled. Conditions read the steps' declared fields.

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
  .output({
    thread: ref(EmailThread),
    kind: stringEnum(["invoice", "quote", "other"]),
    amount: "decimal",
  })
  .run(({ input }) => ({
    thread: input.thread,
    kind: "invoice" as const,
    amount: decimal("1250.00"),
  }))

const recordInvoice = defineWorkflowStep("record-invoice")
  .input({ thread: ref(EmailThread) })
  .output({ thread: ref(EmailThread), invoiceId: "string" })
  .run(({ input }) => ({ thread: input.thread, invoiceId: "inv-1" }))

const fileInvoice = defineAction("file-invoice")
  .params({ thread: param("string") })
  .edits(() => {})

const mailroom = () =>
  defineWorkflow("classify-thread")
    .input({ thread: ref(EmailThread), priority: "integer" })
    .then(loadThread)
    .then(classify)

function definitionError(define: () => unknown): string {
  try {
    define()
  } catch (error) {
    expect(error).toBeInstanceOf(WorkflowDefinitionError)
    return (error as Error).message
  }
  throw new Error("[Test] The definition was accepted.")
}

describe("a condition", () => {
  test("is data: a predicate over flat field ids, recorded on the node it guards", () => {
    const workflow = mailroom()
      .if(({ steps, input, all, any }) =>
        all(
          steps.classify.p.kind.eq("invoice"),
          any(input.p.priority.gte(2), steps.loadThread.p.messages.gt(10))
        )
      )
      .then(recordInvoice)

    const node = workflow.nodes[2]
    expect(workflowConditionShape(node)).toEqual({
      kind: "all",
      predicates: [
        { kind: "property", propertyId: "steps.classify.kind", op: "eq", value: "invoice" },
        {
          kind: "any",
          predicates: [
            { kind: "property", propertyId: "input.priority", op: "gte", value: 2 },
            { kind: "property", propertyId: "steps.loadThread.messages", op: "gt", value: 10 },
          ],
        },
      ],
    })
    expect(JSON.parse(JSON.stringify(node.condition))).toEqual(node.condition)
    expect(workflowConditionShape(workflow.nodes[1])).toBeUndefined()
  })

  test("guards every kind of node, and leaves the chain it was called on as it was", () => {
    const base = mailroom()

    const guarded = base
      .if(({ steps }) => steps.classify.p.kind.eq("invoice"))
      .then(fileInvoice, ({ input }) => ({ params: { thread: input.thread.primaryId } }))
      .if(({ steps }) => steps.classify.p.kind.eq("quote"))
      .sleep(60_000)
      .if(({ steps }) => steps.classify.p.kind.notEq("other"))
      .then(
        defineAgentStep("summarize", { instructions: "Summarize the thread." })
          .input({ thread: ref(EmailThread) })
          .output({ summary: "string" })
          .prompt(({ input }) => `Summarize thread ${input.thread.primaryId}.`)
      )

    expect(guarded.nodes.map((node) => [node.type, node.condition === undefined])).toEqual([
      ["step", true],
      ["step", true],
      ["action", false],
      ["sleep", false],
      ["agent", false],
    ])
    expect(base.nodes).toHaveLength(2)
  })

  test("reads the fields of an AI task's output, which a later condition can check", () => {
    const confirm = defineAgentStep("confirm", { instructions: "Confirm the classification." })
      .input({ thread: ref(EmailThread) })
      .output({ confirmed: "boolean" })
      .prompt(({ input }) => `Confirm the kind of thread ${input.thread.primaryId}.`)

    const workflow = mailroom()
      .then(confirm)
      .if(({ steps }) => steps.confirm.p.confirmed.eq(true))
      .then(recordInvoice, ({ input }) => ({ thread: input.thread }))

    expect(workflow.nodes[3]?.condition).toEqual({
      kind: "property",
      propertyId: "steps.confirm.confirmed",
      op: "eq",
      value: true,
    })
  })

  test("names what is wrong when it reads a field nothing before it declares", () => {
    expect(
      definitionError(() =>
        mailroom()
          // @ts-expect-error recordInvoice comes later
          .if(({ steps }) => steps.recordInvoice.p.invoiceId.isPresent())
          .then(recordInvoice)
      )
    ).toBe(
      '[Sixb] Workflow "classify-thread" condition on "record-invoice": steps.recordInvoice is not a node before it. It can read steps.loadThread, steps.classify.'
    )
    expect(
      definitionError(() =>
        mailroom()
          // @ts-expect-error classify declares no `kinds`
          .if(({ steps }) => steps.classify.p.kinds.eq("invoice"))
          .then(recordInvoice)
      )
    ).toBe(
      '[Sixb] Workflow "classify-thread" condition on "record-invoice": steps.classify has no field "kinds". Its output declares "thread", "kind", "amount".'
    )
    expect(
      definitionError(() =>
        mailroom()
          // @ts-expect-error the input declares no `amount`
          .if(({ input }) => input.p.amount.gt(500))
          .then(recordInvoice)
      )
    ).toBe(
      '[Sixb] Workflow "classify-thread" condition on "record-invoice": the workflow input has no field "amount". It declares "thread", "priority".'
    )
  })

  test("refuses an operator that does not fit its field", () => {
    const where = '[Sixb] Workflow "classify-thread" condition on "record-invoice":'

    expect(
      definitionError(() =>
        mailroom()
          // @ts-expect-error "invoce" is not one of the kinds
          .if(({ steps }) => steps.classify.p.kind.eq("invoce"))
          .then(recordInvoice)
      )
    ).toBe(
      `${where} steps.classify.kind cannot equal "invoce": it is one of "invoice", "quote", "other".`
    )
    expect(
      definitionError(() =>
        mailroom()
          // @ts-expect-error a string enum has no order
          .if(({ steps }) => steps.classify.p.kind.gt("invoice"))
          .then(recordInvoice)
      )
    ).toBe(
      `${where} steps.classify.kind is not a number, so gt() cannot compare it. Use eq() or notEq().`
    )
    expect(
      definitionError(() =>
        mailroom()
          // @ts-expect-error a reference is only present or missing
          .if(({ steps }) => steps.classify.p.thread.eq("thread-417"))
          .then(recordInvoice)
      )
    ).toBe(`${where} steps.classify.thread can only be checked with isPresent() or isMissing().`)
    expect(
      definitionError(() =>
        mailroom()
          // @ts-expect-error a workflow field is never null
          .if(({ steps }) => steps.classify.p.kind.eq(null))
          .then(recordInvoice)
      )
    ).toBe(
      `${where} steps.classify.kind is never null in a workflow. Use isMissing() for a step that was skipped.`
    )
    expect(
      definitionError(() =>
        mailroom()
          .if(({ input }) => input.p.priority.eq(1.5))
          .then(recordInvoice)
      )
    ).toBe(`${where} input.priority cannot equal 1.5: it is a whole number.`)
    expect(
      definitionError(() =>
        mailroom()
          // @ts-expect-error a decimal compares with a decimal string
          .if(({ steps }) => steps.classify.p.amount.gt(500))
          .then(recordInvoice)
      )
    ).toBe(
      `${where} steps.classify.amount cannot equal 500: it is a decimal, compared with a decimal such as decimal("12.50").`
    )
  })

  // Removal proof: check enum membership for every operator in `assertOperatorFits` and `gt(4)`
  // throws "cannot equal 4: it is one of 1, 2, 3, 5, 8".
  test("orders an integer enum by any whole number, and equals one of its values only", () => {
    const estimate = defineWorkflowStep("estimate")
      .input({ thread: ref(EmailThread) })
      .output({ thread: ref(EmailThread), points: integerEnum([1, 2, 3, 5, 8]) })
      .run(({ input }) => ({ thread: input.thread, points: 5 as const }))
    const estimated = () =>
      defineWorkflow("estimate-thread")
        .input({ thread: ref(EmailThread) })
        .then(estimate)

    const workflow = estimated()
      .if(({ steps }) => steps.estimate.p.points.gt(4))
      .then(recordInvoice)
    expect(workflowConditionShape(workflow.nodes[1])).toMatchObject({ op: "gt", value: 4 })

    expect(
      definitionError(() =>
        estimated()
          // @ts-expect-error 4 is not one of the points
          .if(({ steps }) => steps.estimate.p.points.eq(4))
          .then(recordInvoice)
      )
    ).toBe(
      '[Sixb] Workflow "estimate-thread" condition on "record-invoice": steps.estimate.points cannot equal 4: it is one of 1, 2, 3, 5, 8.'
    )
  })

  test("checks a value type's field where its schema is known, at startup otherwise", () => {
    const Channel = defineValueType({
      id: "channel",
      name: "Channel",
      schema: stringEnum(["email", "phone"]),
    })
    const route = (channel: SchemaOrRef) =>
      defineWorkflowStep("route")
        .input({ thread: ref(EmailThread) })
        .output({ thread: ref(EmailThread), channel })
        .run(({ input }) => ({ thread: input.thread, channel: "email" }))
    const routed = (channel: SchemaOrRef): WorkflowDefinition =>
      defineWorkflow("route-thread")
        .input({ thread: ref(EmailThread) })
        .then(route(channel))
        .if(({ steps }) => steps.route.p.channel.eq("fax" as never))
        .then(recordInvoice)
    const message = 'steps.route.channel cannot equal "fax": it is one of "email", "phone".'

    // `valueTypeRef()` carries the schema it refers to.
    expect(definitionError(() => routed(valueTypeRef(Channel)))).toContain(message)

    // A bare reference is resolved once startup knows the project's value types.
    const bare = routed({ type: "valueTypeRef", valueTypeId: Channel.id })
    expect(() =>
      validateWorkflowDefinition(bare, { valueTypesById: new Map([[Channel.id, Channel]]) })
    ).toThrow(message)
  })

  test("is a function that returns a predicate, built once and synchronously", () => {
    const on = '[Sixb] Workflow "classify-thread" .if(...) on "record-invoice"'

    expect(
      definitionError(() =>
        mailroom()
          // @ts-expect-error a condition is a function
          .if(true)
          .then(recordInvoice)
      )
    ).toContain(`${on} takes a function that returns a condition`)
    expect(
      definitionError(() =>
        mailroom()
          // @ts-expect-error a condition returns a predicate
          .if(() => true)
          .then(recordInvoice)
      )
    ).toBe(
      `${on}: its condition must return a predicate built from input.p, steps.<key>.p, all, any or not.`
    )
    expect(
      definitionError(() =>
        mailroom()
          // @ts-expect-error a condition is synchronous
          .if(async ({ steps }) => steps.classify.p.kind.eq("invoice"))
          .then(recordInvoice)
      )
    ).toBe(
      `${on}: its condition returned a promise. A condition is synchronous: it builds a predicate, it does not read data.`
    )
    expect(
      definitionError(() =>
        mailroom()
          .if(() => {
            throw new Error("The classifier is not configured.")
          })
          .then(recordInvoice)
      )
    ).toContain(`${on}: its condition threw.`)
    expect(
      definitionError(() =>
        mailroom()
          .if(({ all }) => all())
          .then(recordInvoice)
      )
    ).toBe(
      '[Sixb] Workflow "classify-thread" condition on "record-invoice": all() needs at least one condition.'
    )
  })

  // Drop the check of the comparisons a condition built, in `buildWorkflowCondition`, to watch
  // `&&` keep the quote check alone.
  test("refuses comparisons joined with &&, which keeps one side only", () => {
    const message =
      '[Sixb] Workflow "classify-thread" .if(...) on "record-invoice": its condition builds a comparison it does not return. Combine comparisons with all(...) or any(...), not && or ||.'

    expect(
      definitionError(() =>
        mailroom()
          .if(
            ({ steps }) => steps.loadThread.p.decided.eq(false) && steps.classify.p.kind.eq("quote")
          )
          .then(recordInvoice)
      )
    ).toBe(message)
  })

  // Put "date" and "timestamp" back among the string fields of `fieldComparison` to watch the
  // comparison be accepted.
  test("only checks a date or a time for presence: it is recorded as it was given", () => {
    const received = defineWorkflowStep("received")
      .input({ thread: ref(EmailThread) })
      .output({ thread: ref(EmailThread), on: "date", at: "timestamp" })
      .run(({ input }) => ({ thread: input.thread, on: "2026-11-29", at: new Date() }))
    const after = defineWorkflow("classify-thread")
      .input({ thread: ref(EmailThread) })
      .then(received)

    expect(
      definitionError(() =>
        after
          // @ts-expect-error a time has no value a condition compares with
          .if(({ steps }) => steps.received.p.at.eq("2026-11-29T09:00:00.000Z"))
          .then(recordInvoice)
      )
    ).toBe(
      '[Sixb] Workflow "classify-thread" condition on "record-invoice": steps.received.at can only be checked with isPresent() or isMissing().'
    )
    expect(
      definitionError(() =>
        after
          // @ts-expect-error nor does a date
          .if(({ steps }) => steps.received.p.on.eq("2026-11-29"))
          .then(recordInvoice)
      )
    ).toContain("steps.received.on can only be checked with isPresent() or isMissing().")
    expect(
      after.if(({ steps }) => steps.received.p.at.isPresent()).then(recordInvoice).nodes
    ).toHaveLength(2)
  })

  test("can guard the first node, reading the input alone", () => {
    const workflow = defineWorkflow("classify-thread")
      .input({ thread: ref(EmailThread), priority: "integer" })
      .endIf(({ input }) => input.p.priority.lt(0))
      .if(({ input }) => input.p.priority.gte(2))
      .then(loadThread)

    expect(workflow.nodes.map((node) => [node.type, node.condition])).toEqual([
      ["end", { kind: "property", propertyId: "input.priority", op: "lt", value: 0 }],
      ["step", { kind: "property", propertyId: "input.priority", op: "gte", value: 2 }],
    ])
    expect(
      defineWorkflow("classify-thread")
        .input({ priority: "integer" })
        .if(({ input }) => input.p.priority.gte(2))
        .sleep(60_000).nodes[0]?.condition
    ).toEqual({ kind: "property", propertyId: "input.priority", op: "gte", value: 2 })
  })

  test("is checked again at startup, on a workflow built by hand", () => {
    const workflow = mailroom().then(recordInvoice)
    const handBuilt = {
      ...workflow,
      nodes: workflow.nodes.map((node, index) =>
        index === 2
          ? {
              ...node,
              condition: { kind: "property", propertyId: "steps.nothing.kind", op: "isPresent" },
            }
          : node
      ),
    }

    expect(() => validateWorkflowDefinition(handBuilt)).toThrow(
      '[Sixb] Workflow "classify-thread" condition on "record-invoice": steps.nothing is not a node before it.'
    )
  })
})

describe("evaluating a condition", () => {
  const condition = mailroom()
    .if(({ steps, not, any }) =>
      any(steps.classify.p.kind.eq("invoice"), not(steps.loadThread.p.decided.eq(false)))
    )
    .then(recordInvoice).nodes[2]?.condition

  test("reads the input and the outputs recorded so far", () => {
    if (!condition) throw new Error("[Test] The node has no condition.")

    const thread = { objectTypeId: "EmailThread", primaryId: "thread-417" }
    const workflowInput = { thread, priority: 1 }

    expect(
      evaluateWorkflowCondition(condition, {
        workflowInput,
        steps: { loadThread: { decided: false }, classify: { kind: "quote" } },
      })
    ).toBe(false)
    expect(
      evaluateWorkflowCondition(condition, {
        workflowInput,
        steps: { loadThread: { decided: false }, classify: { kind: "invoice" } },
      })
    ).toBe(true)
  })

  test("finds the fields of a skipped step missing", () => {
    const missing = mailroom()
      .if(({ steps }) => steps.classify.p.kind.eq("invoice"))
      .then(recordInvoice)
      .if(({ steps }) => steps.recordInvoice.p.invoiceId.isMissing())
      .then(fileInvoice, () => ({ params: { thread: "thread-417" } })).nodes[3]?.condition
    if (!missing) throw new Error("[Test] The node has no condition.")

    expect(
      evaluateWorkflowCondition(missing, {
        workflowInput: {},
        steps: { classify: { kind: "quote" }, recordInvoice: undefined },
      })
    ).toBe(true)
  })
})

describe(".endIf()", () => {
  test("adds an end node, named by its place among the workflow's ends", () => {
    const workflow = mailroom()
      .endIf(({ steps }) => steps.loadThread.p.decided.eq(true))
      .endIf(({ steps }) => steps.classify.p.kind.eq("other"))
      .then(recordInvoice)

    expect(workflow.nodes.map(({ type, id, key }) => ({ type, id, key }))).toEqual([
      { type: "step", id: "load-thread", key: "loadThread" },
      { type: "step", id: "classify", key: "classify" },
      { type: "end", id: "end", key: "end" },
      { type: "end", id: "end-2", key: "end2" },
      { type: "step", id: "record-invoice", key: "recordInvoice" },
    ])
  })

  test("takes an output only from a workflow that declares one", () => {
    expect(
      definitionError(() =>
        mailroom().endIf(
          ({ steps }) => steps.loadThread.p.decided.eq(true),
          // @ts-expect-error the workflow declares no output
          () => ({ kind: "decided" })
        )
      )
    ).toBe(
      'Workflow "classify-thread" .endIf(condition, output) returns an output the workflow does not declare. Add .output({...}) before the first node, or end with the current output: .endIf(condition).'
    )

    const declared = defineWorkflow("classify-thread")
      .input({ thread: ref(EmailThread) })
      .output({ kind: stringEnum(["invoice", "quote", "other", "decided"]) })
      .then(loadThread)
      .endIf(
        ({ steps }) => steps.loadThread.p.decided.eq(true),
        () => ({ kind: "decided" as const })
      )

    expect(declared.output).toEqual({ kind: stringEnum(["invoice", "quote", "other", "decided"]) })
    expect(typeof declared.nodes[1]?.mapper).toBe("function")
  })
})

// Remove `assertDeclaredOutputReachable` from `validateWorkflowDefinition` to watch these
// workflows pass startup, and fail each run only once all its work is done.
describe("a declared output, at startup", () => {
  const archive = defineWorkflowStep("archive")
    .input({ thread: ref(EmailThread) })
    .output({ thread: ref(EmailThread), outcome: "string" })
    .run(({ input }) => ({ thread: input.thread, outcome: "archived" }))
  const declared = () =>
    defineWorkflow("route-thread")
      .input({ thread: ref(EmailThread) })
      .output({ outcome: "string" })
      .then(loadThread)

  function startupError(workflow: WorkflowDefinition): string {
    return definitionError(() => validateWorkflowDefinition(workflow))
  }

  test("is returned at the end of the chain, whichever nodes ran", () => {
    expect(() => validateWorkflowDefinition(declared().then(classify).then(archive))).not.toThrow()

    // When the archive is skipped, the run ends with what classify returned.
    expect(
      startupError(
        declared()
          .then(classify)
          .if(({ steps }) => steps.classify.p.kind.notEq("other"))
          .then(archive)
      )
    ).toBe(
      '[Sixb] Workflow "route-thread" declares output field "outcome", but a run that ends at the end of the workflow returns the output of "classify", which has no "outcome". Return it from that node, or end earlier with .endIf(condition, output).'
    )
    expect(startupError(declared().then(classify))).toContain(
      'ends at the end of the workflow returns the output of "classify"'
    )
  })

  test("is returned at each .endIf() that ends with the current output", () => {
    const ending = declared()
      .then(classify)
      .endIf(
        ({ steps }) => steps.classify.p.kind.eq("other"),
        () => ({ outcome: "ignored" })
      )
      .then(archive)
    expect(() => validateWorkflowDefinition(ending)).not.toThrow()

    const handBuilt = {
      ...ending,
      nodes: ending.nodes.map((node) =>
        node.type === "end" ? { ...node, mapper: undefined } : node
      ),
    }
    expect(startupError(handBuilt)).toContain(
      'a run that ends at "end" returns the output of "classify", which has no "outcome"'
    )
  })
})

describe(".output()", () => {
  test("is declared once, before the first node", () => {
    expect(
      definitionError(() =>
        defineWorkflow("classify-thread")
          .input({})
          .output({ kind: "string" })
          .output({ kind: "string" })
      )
    ).toBe('Workflow "classify-thread" declares .output(...) twice.')
  })
})
