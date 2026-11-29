import { defineObjectType, defineWorkflow, defineWorkflowStep, prop, ref } from "../src"
import type { InferWorkflowOutput } from "../src/workflows/types"

// What a `.forEach()` node gives the next: its counts, with `results` only when asked for.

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

defineWorkflow("history")
  .input({ ids: { type: "array", items: "string" } })
  .forEach(
    declared,
    ({ input }) =>
      input.ids.map((id) => ({ thread: { objectTypeId: "EmailThread" as const, primaryId: id } })),
    { results: true }
  )
  .then(report, ({ steps }) => ({
    line: `${steps.declared.succeeded} ${steps.declared.failed} ${steps.declared.results[0]?.kind}`,
  }))

defineWorkflow("history-counts")
  .input({ ids: { type: "array", items: "string" } })
  .forEach(plain, ({ input }) =>
    input.ids.map((id) => ({ thread: { objectTypeId: "EmailThread" as const, primaryId: id } }))
  )
  // @ts-expect-error results only with `results: true`
  .then(report, ({ steps }) => ({ line: String(steps.plain.results) }))

defineWorkflow("history-items")
  .input({ ids: { type: "array", items: "string" } })
  // @ts-expect-error each item is the child's input
  .forEach(declared, ({ input }) => input.ids.map((id) => ({ id })))

// `.if(c).forEach()`: its counts may be missing.
defineWorkflow("history-if")
  .input({ ids: { type: "array", items: "string" } })
  .if(({ input }) => input.p.ids.isPresent())
  .forEach(declared, ({ input }) =>
    input.ids.map((id) => ({ thread: { objectTypeId: "EmailThread" as const, primaryId: id } }))
  )
  .then(report, ({ steps }) => ({ line: String(steps.declared?.succeeded ?? 0) }))
