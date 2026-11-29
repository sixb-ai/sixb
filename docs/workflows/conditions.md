# Conditions

A node can run on a condition, and a run can end early. Conditions are written with the same
predicates as [schedules](../schedules/overview.md) and [rules](../rules/overview.md), and Sixb
checks them when the project starts.

File: `workflows/route-thread.ts`

```ts
import { defineWorkflow, ref, stringEnum } from "@sixb/core"
import { EmailThread } from "../ontology/email-thread"

export const routeThread = defineWorkflow("route-thread")
  .input({ thread: ref(EmailThread) })
  .output({ outcome: stringEnum(["decided", "archived"]) })
  .then(loadThread)
  .endIf(
    ({ steps }) => steps.loadThread.p.decided.eq(true),
    () => ({ outcome: "decided" })
  )
  .then(classify)
  .if(({ steps }) => steps.classify.p.kind.eq("invoice"))
  .then(recordInvoice)
  .then(archive) // returns { thread, outcome: "archived" }
```

- `.if(condition).then(node)` runs the node only when the condition holds. Otherwise the node is
  recorded **skipped**, and the run goes on. Any node takes a condition: a step, an action, an AI
  task, an intervention, or `.if(condition).sleep(ms)`.
- `.endIf(condition)` ends the run `succeeded` when the condition holds. The nodes after it don't
  run. Both can come first, reading the input alone:
  `.endIf(({ input }) => input.p.amount.lte(0))`.
- A condition is evaluated once, when the run reaches its node, and its outcome is recorded. A
  worker that stops, or a deploy that changes the condition, never changes it for a run that got
  there.

## Write a condition

A condition reads the workflow `input` and the outputs of the nodes before it, in `steps`:

| Write | Holds when |
| --- | --- |
| `steps.classify.p.kind.eq("invoice")` | the field equals the value; `notEq` for the opposite |
| `input.p.amount.gt(500)` | `gt`, `gte`, `lt`, `lte`: numbers and decimals (`"12.50"`) |
| `steps.recordInvoice.p.invoiceId.isPresent()` | the field has a value; `isMissing()` for none |
| `all(a, b)`, `any(a, b)`, `not(a)` | combine conditions, across steps too |

`all`, `any` and `not` come with `input` and `steps`: `({ steps, any }) => any(...)`. Combine with
them, not with `&&` or `||`, which keep one side only: Sixb refuses a condition joined with `&&`.
A condition runs once, when the workflow is defined, so it builds a predicate and reads no data.

Values are typed from the step's output: `eq("invoce")` on `stringEnum(["invoice", "quote"])`
does not compile. Dates, times, references, lists and objects only take `isPresent()` and
`isMissing()`.

A field of a step that was skipped is missing: `eq` doesn't hold, `notEq` and `isMissing()` do, as
in [rules](../rules/overview.md).

## After a skipped node

- In a later mapper, `steps.recordInvoice` is `Output | undefined`.
- The next node receives the output of the last node that ran. Without a mapper, it must accept
  both outputs: `archive` above takes `{ thread }`, which `classify` and `recordInvoice` both
  return.

## Declare the run's output

`.output({...})`, before the first node, declares what a run returns. Sixb checks it when the run
ends and records it:

- at the end of the chain, the declared fields of the last output, the others left out;
- at an `.endIf(condition, output)`, what its mapper returns. Without a mapper, the current output
  must fit the declaration.

At startup, Sixb checks that every way a run can end returns each declared field, and names the
node that doesn't. A value that doesn't fit its schema fails the run when it ends, naming the node
it comes from.

Without `.output()`, a run returns the output of the last node that ran, an action excepted, and
`.endIf()` takes no mapper.

## Why there is no `.else`

Each `.if()` guards one node and reads on its own line, so nothing runs every true case by
surprise. For two branches, write two conditions:

```ts
  .if(({ steps }) => steps.classify.p.kind.eq("invoice")).then(recordInvoice)
  .if(({ steps }) => steps.classify.p.kind.eq("quote")).then(recordQuote, toQuote)
```

A branch with several steps belongs in a workflow of its own.
