import { describe, expect, test } from "bun:test"
import {
  defineAction,
  defineAgentStep,
  defineGroup,
  defineIntervention,
  defineObjectType,
  defineValueType,
  defineWorkflow,
  defineWorkflowStep,
  interventionField,
  param,
  prop,
  ref,
  type SandboxFactory,
  stringEnum,
  valueTypeRef,
  type WorkflowDefinition,
} from "../src"
import type { LanguageModel } from "../src/models"
import { hashWorkflowShape, workflowShape } from "../src/workflows/shape"

const shapeHash = (workflow: WorkflowDefinition) => hashWorkflowShape(workflowShape(workflow))
const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const Money = defineValueType({ id: "money", name: "Money", schema: "double" })

const model: LanguageModel = {
  providerId: "gateway",
  modelId: "fast-model",
  definition: { kind: "language", providerId: "gateway", modelId: "fast-model", capabilities: {} },
  async stream() {
    throw new Error("Shape tests run no model.")
  },
}

const reviewers = defineGroup("reviewers", { label: "Reviewers" })

function classify(kinds: string[]) {
  return defineWorkflowStep("classify")
    .input({ thread: ref(EmailThread) })
    .output({ kind: stringEnum(kinds as [string, ...string[]]), amount: valueTypeRef(Money) })
    .run(() => ({ kind: kinds[0]!, amount: 0 }))
}

function recordInvoice(note: string) {
  return defineAction("record-invoice")
    .on(EmailThread)
    .params({ note: param("string") })
    .writeback(async () => {
      void note
    })
}

const approve = defineIntervention("approve-invoice", { description: "Check the amount." })
  .input({ kind: "string" })
  .response({
    approved: interventionField("boolean", { required: true }),
    note: interventionField("string", { required: false, description: "Why" }),
  })

const summarize = defineAgentStep("summarize", {
  model,
  instructions: "Summarize the thread.",
  groups: [reviewers],
  maxSteps: 12,
})
  .input({ thread: ref(EmailThread) })
  .output({ summary: "string" })
  .prompt(({ input }) => `Summarize ${input.thread.primaryId}.`)

function classifyThread(options: { kinds?: string[]; note?: string } = {}) {
  return defineWorkflow("classify-thread")
    .input({ thread: ref(EmailThread) })
    .then(classify(options.kinds ?? ["invoice", "quote"]))
    .then(recordInvoice(options.note ?? "recorded"), ({ input }) => ({
      subject: input.thread,
      params: { note: "from the workflow" },
    }))
    .then(approve, ({ steps }) => ({ kind: steps.classify.kind }))
    .then(summarize, ({ input }) => ({ thread: input.thread }))
}

describe("workflowShape", () => {
  test("is the same for the same definition, built twice", () => {
    expect(shapeHash(classifyThread())).toBe(shapeHash(classifyThread()))
    expect(workflowShape(classifyThread())).toEqual(workflowShape(classifyThread()))
  })

  test("doesn't depend on the order fields are written in", () => {
    const step = (output: Record<string, "string" | "double">) =>
      defineWorkflow("totals")
        .input({})
        .then(
          defineWorkflowStep("total")
            .input({})
            .output(output)
            .run(() => ({}) as never)
        )

    expect(shapeHash(step({ amount: "double", currency: "string" }))).toBe(
      shapeHash(step({ currency: "string", amount: "double" }))
    )
  })

  test("names an action by id, so changing the action leaves the workflow's hash alone", () => {
    const before = classifyThread({ note: "before" })
    const after = classifyThread({ note: "after" })

    expect(workflowShape(before).nodes[1]).toEqual({
      type: "action",
      id: "record-invoice",
      key: "recordInvoice",
      action: { kind: "action", id: "record-invoice" },
    })
    expect(shapeHash(after)).toBe(shapeHash(before))
  })

  test("leaves code out: a handler, a mapper or a prompt changing keeps the hash", () => {
    const before = defineWorkflow("one-step")
      .input({ thread: ref(EmailThread) })
      .then(summarize, ({ input }) => ({ thread: input.thread }))
    const after = defineWorkflow("one-step")
      .input({ thread: ref(EmailThread) })
      .then(summarize, () => ({ thread: { objectTypeId: "EmailThread" as const, primaryId: "b" } }))

    expect(shapeHash(after)).toBe(shapeHash(before))

    // Plain data: a function anywhere in it would not survive the round trip.
    const shape = workflowShape(classifyThread())
    expect(JSON.parse(JSON.stringify(shape))).toEqual(shape)
  })

  test("changes with what a run relies on: a schema, or the order of the nodes", () => {
    const base = shapeHash(classifyThread())

    expect(shapeHash(classifyThread({ kinds: ["invoice", "quote", "other"] }))).not.toBe(base)

    const reordered = defineWorkflow("classify-thread")
      .input({ thread: ref(EmailThread) })
      .then(summarize, ({ input }) => ({ thread: input.thread }))
      .then(classify(["invoice", "quote"]), ({ input }) => ({ thread: input.thread }))
    expect(shapeHash(reordered)).not.toBe(base)
  })

  // Leave the step policies or the sleep out of `nodeShape` to watch these hashes stay equal.
  test("changes with a step's retry policy or time limit, and with a sleep's duration", () => {
    const step = (options?: Parameters<typeof defineWorkflowStep>[1]) =>
      defineWorkflowStep("load-thread", options)
        .input({ thread: ref(EmailThread) })
        .output({ thread: ref(EmailThread) })
        .run(({ input }) => ({ thread: input.thread }))
    const followUp = (
      options?: Parameters<typeof defineWorkflowStep>[1],
      sleepMs: number | "computed" = 60_000
    ) => {
      const draft = defineWorkflow("follow-up")
        .input({ thread: ref(EmailThread) })
        .then(step(options))
      return sleepMs === "computed"
        ? draft.sleep(() => ({ until: new Date() }))
        : draft.sleep(sleepMs)
    }
    const base = shapeHash(followUp())

    expect(shapeHash(followUp())).toBe(base)
    expect(shapeHash(followUp({ retry: { attempts: 3 } }))).toBe(base)
    expect(shapeHash(followUp({ retry: { attempts: 5 } }))).not.toBe(base)
    expect(shapeHash(followUp({ timeoutMs: 120_000 }))).not.toBe(base)
    expect(shapeHash(followUp(undefined, 120_000))).not.toBe(base)
    expect(shapeHash(followUp(undefined, "computed"))).not.toBe(base)
    expect(workflowShape(followUp(undefined, "computed")).nodes[1]).toEqual({
      type: "sleep",
      id: "sleep",
      key: "sleep",
      durationMs: "computed",
    })
  })

  // Leave `workflowConditionShape` or the output out of `workflowShape` to watch these hashes stay
  // equal.
  test("changes with a node's condition, an end, and a declared output", () => {
    const loadThread = defineWorkflowStep("load-thread")
      .input({ thread: ref(EmailThread) })
      .output({ thread: ref(EmailThread), decided: "boolean", kind: "string" })
      .run(({ input }) => ({ thread: input.thread, decided: false, kind: "invoice" }))
    const route = (options: { kind?: string; output?: boolean; mapped?: boolean } = {}) => {
      const draft = defineWorkflow("route-thread").input({ thread: ref(EmailThread) })
      const declared = draft.output({ kind: "string" })
      // One draft type for both: a chain's declared output is part of its type.
      const chain = (options.output ? declared : (draft as unknown as typeof declared)).then(
        loadThread
      )
      const ended = options.mapped
        ? chain.endIf(
            ({ steps }) => steps.loadThread.p.decided.eq(true),
            () => ({ kind: "decided" }) as never
          )
        : chain.endIf(({ steps }) => steps.loadThread.p.decided.eq(true))

      return ended
        .if(({ steps }) => steps.loadThread.p.kind.eq(options.kind ?? "invoice"))
        .sleep(60_000)
    }
    const base = shapeHash(route())

    expect(shapeHash(route())).toBe(base)
    expect(shapeHash(route({ kind: "quote" }))).not.toBe(base)
    expect(shapeHash(route({ output: true }))).not.toBe(base)
    expect(shapeHash(route({ output: true, mapped: true }))).not.toBe(
      shapeHash(route({ output: true }))
    )

    const shape = workflowShape(route({ output: true }))
    expect(shape.output).toEqual({ kind: "string" })
    expect(shape.nodes.slice(1)).toEqual([
      {
        type: "end",
        id: "end",
        key: "end",
        output: "current",
        condition: {
          kind: "property",
          propertyId: "steps.loadThread.decided",
          op: "eq",
          value: true,
        },
      },
      {
        type: "sleep",
        id: "sleep",
        key: "sleep",
        durationMs: 60_000,
        condition: {
          kind: "property",
          propertyId: "steps.loadThread.kind",
          op: "eq",
          value: "invoice",
        },
      },
    ])
  })

  test("writes each node's declaration, and embedded definitions as references", () => {
    const shape = workflowShape(classifyThread())

    expect(shape).toEqual({
      id: "classify-thread",
      input: { thread: { type: "objectRef", objectTypeId: "EmailThread" } },
      triggers: [],
      nodes: [
        {
          type: "step",
          id: "classify",
          key: "classify",
          input: { thread: { type: "objectRef", objectTypeId: "EmailThread" } },
          output: {
            kind: { type: "enum", valueType: "string", values: ["invoice", "quote"] },
            amount: { type: "valueTypeRef", valueTypeId: "money" },
          },
          retry: { attempts: 3, backoffMs: 2_000, maxBackoffMs: 300_000 },
        },
        {
          type: "action",
          id: "record-invoice",
          key: "recordInvoice",
          action: { kind: "action", id: "record-invoice" },
        },
        {
          type: "intervention",
          id: "approve-invoice",
          key: "approveInvoice",
          description: "Check the amount.",
          input: { kind: "string" },
          response: {
            approved: { schema: "boolean", required: true },
            note: { schema: "string", required: false, description: "Why" },
          },
        },
        {
          type: "agent",
          id: "summarize",
          key: "summarize",
          input: { thread: { type: "objectRef", objectTypeId: "EmailThread" } },
          output: { summary: "string" },
          instructions: "Summarize the thread.",
          model: { providerId: "gateway", modelId: "fast-model" },
          maxSteps: 12,
          groups: [{ kind: "group", id: "reviewers" }],
          tools: [],
          skills: [],
        },
      ],
    })
  })

  test("never reads a sandbox's recipe, so its credentials can't reach the shape", () => {
    const workflow = defineWorkflow("repair").input({}).then(summarizeWith())
    const untouchable = new Proxy({} as SandboxFactory, {
      get(_target, property) {
        throw new Error(`[Test] The shape read the sandbox's '${String(property)}'.`)
      },
      ownKeys() {
        throw new Error("[Test] The shape listed the sandbox's keys.")
      },
    })
    const handBuilt: WorkflowDefinition = {
      ...workflow,
      nodes: workflow.nodes.map((node) =>
        node.type === "agent"
          ? { ...node, agentStep: { ...node.agentStep, sandbox: untouchable } }
          : node
      ),
    }

    expect(workflowShape(handBuilt).nodes[0]).toMatchObject({ type: "agent", sandbox: true })
  })
})

function summarizeWith() {
  return defineAgentStep("fix", { model: "standard", instructions: "Fix it." })
    .input({})
    .output({ summary: "string" })
    .prompt(() => "Fix it.")
}
