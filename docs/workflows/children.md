# Run another workflow

A workflow can start runs of another workflow and wait for them: `.then(childWorkflow)` for one
run, `.forEach(childWorkflow, items)` for one run per item. Each child is an ordinary run, with its
own retries, page and Cancel, linked to the run that started it.

```ts
// workflows/classify-thread.ts
export const classifyThread = defineWorkflow("classify-thread")
  .input({ thread: ref(EmailThread) })
  .output({ kind: stringEnum(["invoice", "quote", "other"]) })
  .then(loadThread)
  .then(classify)

// workflows/classify-history.ts
export const classifyHistory = defineWorkflow("classify-history")
  .input({})
  .then(listThreads)
  .forEach(classifyThread, ({ steps }) => steps.listThreads.threads.map((thread) => ({ thread })), {
    concurrency: 10,
  })
  .then(report, ({ steps }) => ({
    classified: steps.classifyThread.succeeded,
    failed: steps.classifyThread.failed,
  }))
```

A branch with several steps is a small workflow too, behind a condition:

```ts
.if(({ steps }) => steps.classify.p.kind.eq("quote")).then(handleQuote, ({ input }) => ({
  thread: input.thread,
}))
```

## What the next node gets

| Node | Output |
| --- | --- |
| `.then(child)` | The child's [declared output](conditions.md#declare-the-runs-output), or `{ runId }` when it declares none |
| `.forEach(child, items)` | `{ succeeded, failed }`, plus `results` with `results: true` |

- Without a mapper, `.then(child)` passes the current output to the child, cut to the fields its
  input declares, as for a step.
- A child typed only as `WorkflowDefinition` gives `Record<string, unknown>`: export it without the
  annotation to keep its output's type.
- `results` lists the children's outputs in item order, `null` for one that failed. It needs a
  child that declares `.output()`, and every output lands in the parent's run: leave it off for
  large fan-outs.

## `.forEach()`

| Option | Default | |
| --- | --- | --- |
| `concurrency` | `10` | Children in progress at once, at most 100 |
| `results` | `false` | Collect the children's outputs |
| `allowFailures` | `false` | Succeed even when children failed |

- `items` runs once, when the node starts, and returns one input per child. Each item is stored in
  its child run, not in the parent. A run resumed after a deploy that changed what `items` returns,
  while it was still starting children, fails with `workflow.definition_changed`.
- Children start in item order, `concurrency` at a time: each one that ends lets the next start. A
  child that sleeps or waits on an AI task counts as in progress.
- A child that declares its own [`.concurrency()`](concurrency.md) also waits for its key.
- At most 10,000 items per node. Split larger sets across runs, one per page of items.

## Failures

- A child that fails or is cancelled fails a `.then(child)` node with `workflow.child_failed`,
  naming the child run.
- `.forEach()` never stops early: it waits for every child, then fails with
  `workflow.child_failed` if any of them failed, unless `allowFailures: true`.
- A child retries its own steps. The node does not run a failed child again.

## Cancel

A run that is cancelled, or fails, cancels the children it started, and theirs, with what they wait
for. The run ends at once; its children end within seconds, a thousand at a time, and none of them
starts after their parent ended.

## Runs and pages

- A child runs as whoever requested its parent, under the same permissions.
- Child run ids derive from the parent's: `<runId>:workflow:<node>` and
  `<runId>:workflow:<node>:<item>`. A node that resumes after a crash finds the children it
  already started and starts none twice.
- A workflow cannot reach itself through its children: a cycle fails at startup.
- The run page shows "37 of 120 runs done" on the node and lists its children. Activity lists the
  parent only.
- `GET /api/workflow-runs?parentNodeRunId=<nodeRunId>` lists a node's children; a `.forEach()`
  child carries `itemIndex`, its item's place in `items` from 0.
