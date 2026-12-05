import {
  defineObjectType,
  defineWorkflow,
  defineWorkflowStep,
  prop,
  ref,
  type WorkflowDefinition,
} from "../src"
import type { InferWorkflowOutput } from "../src/workflows/types"

// What a child node gives the next: the child's declared output, or its run id without one.

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const EmailThread = defineObjectType({
  id: "EmailThread",
  name: "Email thread",
  properties: [prop("id", "string", { required: true, primary: true })],
})

const classify = defineWorkflowStep("classify")
  .input({ thread: ref(EmailThread) })
  .output({ kind: "string" })
  .run(() => ({ kind: "other" }))

const report = defineWorkflowStep("report")
  .input({ line: "string" })
  .output({})
  .run(() => ({}))

const declared = defineWorkflow("declared")
  .input({ thread: ref(EmailThread) })
  .output({ kind: "string" })
  .then(classify)
const plain = defineWorkflow("plain")
  .input({ thread: ref(EmailThread) })
  .then(classify)

export type DeclaredOutput = Expect<Equal<InferWorkflowOutput<typeof declared>, { kind: string }>>
export type NoOutput = Expect<Equal<InferWorkflowOutput<typeof plain>, undefined>>

defineWorkflow("route")
  .input({ thread: ref(EmailThread) })
  .then(declared)
  .then(report, ({ steps }) => ({ line: steps.declared.kind }))

defineWorkflow("route-plain")
  .input({ thread: ref(EmailThread) })
  .then(plain)
  .then(report, ({ steps }) => ({ line: steps.plain.runId }))

defineWorkflow("route-plain-kind")
  .input({ thread: ref(EmailThread) })
  .then(plain)
  // @ts-expect-error a child without a declared output gives only its run id
  .then(report, ({ steps }) => ({ line: steps.plain.kind }))

// @ts-expect-error the current output must fit the child's input without a mapper
defineWorkflow("route-mismatch").input({ id: "string" }).then(declared)

defineWorkflow("route-mapped")
  .input({ id: "string" })
  .then(declared, ({ input }) => ({
    thread: { objectTypeId: "EmailThread" as const, primaryId: input.id },
  }))

defineWorkflow("route-if")
  .input({ thread: ref(EmailThread) })
  .if(({ input }) => input.p.thread.isPresent())
  .then(declared)
  .then(report, ({ steps }) => ({ line: steps.declared?.kind ?? "skipped" }))

// A child typed only as `WorkflowDefinition`, as projects export them: its output is unknown.
const annotated: WorkflowDefinition = declared
defineWorkflow("route-annotated")
  .input({ thread: ref(EmailThread) })
  .then(annotated, () => ({}))
  .then(report, ({ steps }) => ({ line: String(steps.declared?.kind) }))
