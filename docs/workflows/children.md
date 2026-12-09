# Run another workflow

A workflow can start a run of another workflow and wait for it with `.then(childWorkflow)`. The
child is an ordinary run, with its own retries, page and Cancel, linked to the run that started it.

```ts
// workflows/classify-thread.ts
export const classifyThread = defineWorkflow("classify-thread")
  .input({ thread: ref(EmailThread) })
  .output({ kind: stringEnum(["invoice", "quote", "other"]) })
  .then(loadThread)
  .then(classify)

// workflows/route-thread.ts
export const routeThread = defineWorkflow("route-thread")
  .input({ thread: ref(EmailThread) })
  .then(classifyThread)
  .then(record, ({ steps }) => ({ kind: steps.classifyThread.kind }))
```

A branch with several steps is a small workflow too, behind a condition:

```ts
.if(({ steps }) => steps.classify.p.kind.eq("quote")).then(handleQuote, ({ input }) => ({
  thread: input.thread,
}))
```

## What the next node gets

The child's [declared output](conditions.md#declare-the-runs-output), or `{ runId }` when it
declares none.

- Without a mapper, `.then(child)` passes the current output to the child, cut to the fields its
  input declares, as for a step.
- A child typed only as `WorkflowDefinition` gives `Record<string, unknown>`: export it without the
  annotation to keep its output's type.

## Failures

- A child that fails or is cancelled fails the node with `workflow.child_failed`, naming the child
  run.
- A child retries its own steps. The node does not run a failed child again.

## Cancel

A run that is cancelled, or fails, cancels the children it started, and theirs, with what they wait
for. The run ends at once; its children end within seconds, and none of them starts after their
parent ended.

## Runs and pages

- A child runs as whoever requested its parent, under the same permissions.
- A child's run id derives from the parent's: `<runId>:workflow:<node>`. A node that resumes after
  a crash finds the child it already started and starts none twice.
- A workflow cannot reach itself through its children: a cycle fails at startup.
- The run page lists the child on its node. Activity lists the parent only.
