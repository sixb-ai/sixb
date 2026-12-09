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

function host(workflows: readonly WorkflowDefinition[]) {
  return new SixbHost({ ontology: [EmailThread], workflows, ...createTestRuntimeDeps() })
}

describe("child workflow nodes", () => {
  test("are named after the workflow they run, and say so in the shape", () => {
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
  })

  test("derive their children's ids from the parent run", () => {
    expect(workflowChildRunId("run-1", 2)).toBe("run-1:workflow:2")
  })

  test("a child must be registered with the project", () => {
    const route = defineWorkflow("route-thread")
      .input({ thread: ref(EmailThread) })
      .then(classifyThread)

    expect(() => host([route])).toThrow(
      'Workflow "route-thread" runs workflow "classify-thread", which is not registered.'
    )
    expect(() => host([route, classifyThread])).not.toThrow()
  })

  // Reproduce: drop `assertWorkflowChildren`'s cycle walk; the host starts with a cycle.
  test("a workflow that reaches itself through its children fails at startup", () => {
    const leaf = defineWorkflowStep("leaf")
      .input({})
      .output({})
      .run(() => ({}))
    const a0 = defineWorkflow("a").input({}).then(leaf)
    const b = defineWorkflow("b").input({}).then(a0)
    const c = defineWorkflow("c").input({}).then(b)
    // "a" as the project registers it: the same id, now running "c".
    const a = defineWorkflow("a").input({}).then(c)

    expect(() => host([a, b, c])).toThrow(
      'Workflow "a" runs itself through its children: "a" → "c" → "b" → "a".'
    )
  })
})
