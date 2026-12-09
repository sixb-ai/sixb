import { describe, expect, test } from "bun:test"
import {
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  prop,
  ref,
  SixbHost,
  type WorkflowDefinition,
} from "../src"
import { workflowChildRunId } from "../src/workflows/children"
import { workflowShape } from "../src/workflows/shape"
import { createTestRuntimeDeps } from "./test-runtime-deps"

const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const classify = defineWorkflowStep("classify")
  .input({ thread: ref(EmailThread) })
  .output({ kind: "string" })
  .run(() => ({ kind: "other" }))

const classifyThread = defineWorkflow("classify-thread")
  .input({ thread: ref(EmailThread) })
  .output({ kind: "string" })
  .then(classify)

const listThreads = defineWorkflowStep("list-threads")
  .input({})
  .output({ ids: { type: "array", items: "string" } })
  .run(() => ({ ids: [] }))

function host(workflows: readonly WorkflowDefinition[]) {
  return new SixbHost({ ontology: [EmailThread], workflows, ...createTestRuntimeDeps() })
}

describe(".forEach() nodes", () => {
  test("say so in the shape, with their policy", () => {
    const history = defineWorkflow("classify-history")
      .input({})
      .then(listThreads)
      .forEach(classifyThread, ({ steps }) =>
        steps.listThreads.ids.map((id) => ({
          thread: { objectTypeId: "EmailThread" as const, primaryId: id },
        }))
      )
    const route = defineWorkflow("route-thread")
      .input({ thread: ref(EmailThread) })
      .then(classifyThread)

    expect(workflowShape(route).nodes).toEqual([
      {
        type: "workflow",
        id: "classify-thread",
        key: "classifyThread",
        workflow: { kind: "workflow", id: "classify-thread" },
      },
    ])
    expect(workflowShape(history).nodes[1]).toEqual({
      type: "forEach",
      id: "classify-thread",
      key: "classifyThread",
      workflow: { kind: "workflow", id: "classify-thread" },
      concurrency: 10,
      results: false,
      allowFailures: false,
    })
  })

  test("derive their children's ids from the parent run and the item", () => {
    expect(workflowChildRunId("run-1", 2, 37)).toBe("run-1:workflow:2:37")
  })

  test(".if(condition).forEach() carries its condition into the shape", () => {
    const history = defineWorkflow("classify-history")
      .input({ backfill: "boolean" })
      .if(({ input }) => input.p.backfill.eq(true))
      .forEach(classifyThread, () => [])

    expect(workflowShape(history).nodes[0]).toMatchObject({
      type: "forEach",
      condition: { kind: "property", propertyId: "input.backfill", op: "eq", value: true },
    })
  })

  test(".forEach() checks its options when the workflow is defined", () => {
    const draft = defineWorkflow("history").input({}).then(listThreads)
    const items = () => []

    expect(() => draft.forEach(classifyThread, items, { concurrency: 101 })).toThrow(
      "concurrency must be an integer from 1 to 100"
    )
    expect(() => draft.forEach(classifyThread, items, { concurrency: 0 })).toThrow(
      "concurrency must be an integer from 1 to 100"
    )
    expect(() =>
      draft.forEach(classifyThread, items, { parallel: 3 } as unknown as { concurrency: number })
    ).toThrow('unknown option "parallel"')
    expect(() => draft.forEach(classifyThread, "threads" as never)).toThrow(
      "takes a function that returns the items"
    )
  })

  test("results needs a child that declares its output", () => {
    const plain = defineWorkflow("plain")
      .input({ thread: ref(EmailThread) })
      .then(classify)
    const history = defineWorkflow("history")
      .input({})
      .forEach(plain, () => [], { results: true })

    expect(() => host([history, plain])).toThrow('collects outputs "plain" does not declare')
  })
})
