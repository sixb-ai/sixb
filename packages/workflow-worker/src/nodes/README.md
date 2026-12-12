# Step attempts, sleeps and conditions

How a step tries again, times out, and how a run sleeps, without holding a worker between two
attempts or while it sleeps; how a node runs on a condition and a run ends early. Public behavior:
`docs/workflows/runs.md`, `docs/workflows/conditions.md`.

## One node run per step

A step's attempts share its node run (`<runId>:node:<index>`). The row holds `attempt`, the attempt
the node is on, `error`, the latest failed attempt's error (kept while the next attempt runs,
cleared when the node succeeds), and `earlier_errors`, the ten most recent before it.
`nodes.retry` moves a running node to its next attempt; any write that replaces `error` (a retry,
`finish`, a cancel) moves the old one into `earlier_errors` (`withEarlierError`, and the same rule
in SQL for a cancel). Those writes read the node's lock columns only, never its input. The happy path writes what it
always did: `start`, then `finish`.

## The attempt loop (`step-node-executor.ts`)

- Each attempt runs the handler, then validates its output. An error is retried when attempts are
  left and `isRetryableStepError` (core `workflows/retry.ts`) says so: it reads the error and its
  causes, outermost first, and the first that decides wins (a `WorkflowStepError` with `retryable`,
  a non-retryable Sixb code, a failed action run with a non-retryable failure).
- The wait is `stepRetryDelayMs`: 2 s ×4, capped, minus up to half at random.
- Under `IN_PROCESS_RETRY_MAX_MS` (10 s) the worker records the attempt and waits on a timer that
  the worker's signal cuts short. A stop leaves the node running on its new attempt; recovery runs
  that attempt.
- From 10 s up, the attempt is recorded the same way, then the run parks with `reason: "retry"`
  and the wake time. A worker that stops between the two leaves the node running on its next
  attempt, which recovery runs at once: the backoff is lost, not the attempt. The resume
  (`createForTimedResume` in `workflow-run-session.ts`) takes the run and moves the node back to
  running in one transaction, then runs the node from its recorded attempt, on the input it
  recorded (`restore`): a mapper that reads the clock or makes an id is not called again.
- A worker that stops is not a failed attempt: an abort is rethrown before anything is counted, so
  `attemptKey` (`<runId>:<nodeKey>:attempt:<n>`) is the same when the attempt runs again. Its
  `attempt` segment is no kind of id the engine derives (`:node:`, `:action:`), so no node key, an
  `action` step included, makes it another record's id.

Action nodes and agent steps keep one attempt: an action run id replays its recorded failure, and
the agent worker fails the node and the run in one transaction.

## Time limits

`timeoutMs` races the attempt against a timer. At the deadline the timer settles the race with
`workflow.step_timeout` (retryable: a slow provider is the usual cause) before it aborts the
attempt's signal, so the attempt's own error never replaces it. The attempt gets
`bindToAttempt(sixb, deadline)` (`execution/attempt-facade.ts`): a proxy over every capability the
attempt reaches through `sixb`, at once or through a promise (a facade, a query builder, the client
`sixb.connector()` resolves to), that throws the deadline's error from each call after it. Plain data
and definitions (a `kind` and an `id`) come back as they are, so they keep their identity and
clone; frozen properties pass through, as a proxy requires. Calls made before the deadline go on.
The abandoned promise is kept from rejecting unhandled, and the abandonment is logged once.

A proxy rather than a check where the runtime writes: what the attempt can reach includes clients
of third-party SDKs a connector hands out, which no runtime write path sees. A function that looks
`sixb` up in a WeakMap of its own, outside the facade, gets the proxy and finds nothing.

`timeoutMs` is at most 2,147,483,647 ms, the longest timer the runtime keeps; the backoffs and
`.sleep(ms)` at most 100 years, so a wake time stays a valid date. Both are checked when the step
or workflow is defined.

## Sleeps (`sleep-node-executor.ts`)

A sleep's wake time is computed once, in `prepare`, and recorded as the node's input `{ until }`.
A mapper must return a valid `Date` or an ISO 8601 time with its offset; anything else, a time
without an offset included, fails the node at once.
A run recovered with its sleep node still running reads it back through the executor's `restore`
hook instead of computing it again, which `WorkflowNodeRunner` calls for any node a recovery picks
up. The sleep parks with `reason: "sleep"`; its resume finishes the node in the transaction that
takes the run, and the next node gets the output of the node before the sleep.

## Conditions (`execution/workflow-node-runner.ts`, `end-node-executor.ts`)

A condition is a predicate built once, when the workflow is defined (core `workflows/conditions.ts`,
which also owns its serialized form, `workflowConditionShape`). Its fields are flat ids,
`input.<field>` and `steps.<key>.<field>`, evaluated by the shared `evaluatePredicate`.

- The runner evaluates it before the node's `prepare`, and only for a node with no record: a node
  recovered running already passed its condition, so recovery never evaluates it again, even
  after a deploy that changed it.
- It reads `state.recorded`: the input and each node's output as the run records them, kept beside
  `state.steps` wherever a node's output enters the state. A live run and a recovered one read the
  same values: a `Date` a step returned reads as the string recorded, not as a `Date`.
- A false condition is one write: `nodes.start` with `status: "skipped"`, finished as it starts,
  with no input or output, then `workflow.run.node.skipped`. The state is left as it was: the
  node's key stays `undefined`, and the next node gets the output of the last one that ran.
- Recovery counts a skipped node as settled, like a succeeded one (`isSettled`).
- `.endIf()` is an `end` node. When its condition holds, it records the output the run ends with
  (its mapper's, or the current output cut to a declared `.output()`), and the run finishes with
  it. Its output never enters `steps`, live or recovered. A run recovered after its end node
  succeeded resumes at the workflow's end, and `reconstructWorkflowState` stops at that node:
  nothing after it has a record.
- Startup checks that every way a run can end returns each declared field (core
  `assertDeclaredOutputReachable`). The values are checked when the run ends, whichever way, before
  the write: a recovered end after a deploy changed `.output()` included. An output that does not
  fit fails with `workflow.node_failed`, naming the node it comes from (the end node, or the last
  node that returned an output) and the fields, never their values (`outputMismatch`).

## Child workflows (`child-node-executors.ts`, `for-each-node-executor.ts`, `execution/children.ts`)

`.then(childWorkflow)` is a `workflow` node, `.forEach(childWorkflow, items)` a `forEach` node.
Both start child runs, park with `reason: "children"`, and finish once every child has ended.

- **Starting.** The node counts its children (`children.count`, grouped by status), and starts the
  ones from that count on, through core's `dispatchWorkflowChildren`: batches of 200, each one
  transaction that writes the children's executions in one statement (caused by the parent's, so
  they keep its requester) and their runs. `children.queue` locks the node's row, then the parent's,
  and checks its token: a parent cancelled or taken over meanwhile starts nothing more. Batches
  commit in order, so after a crash the children that exist are the first ones, and the count says
  where to go on. Each batch's startable children get their jobs once it commits.
- **Items.** A `forEach` node records `{ items, itemsHash }`. Its items are computed in `prepare`,
  and again only by a run recovered mid-dispatch, which fails with `workflow.definition_changed`
  unless they hash the same.
- **Ids.** `workflowChildRunId`: `<runId>:workflow:<nodeIndex>` and `…:<itemIndex>`.
- **Writeback decisions.** On a branch, a run's request may decide its steps' writebacks
  (`run.simulate`, by step key). The job carries it, resumed or not: an action node passes its own
  key's decision with its action request, and `runChildren` stores its node key's share on every
  child, replacements included, which decides for the child's own steps the same way.
- **Concurrency is admission.** A `forEach` child records its node's `concurrency` as
  `siblingLimit`, and starts only once its node admits it (`admittedAt`). The batch that queues
  children admits the first window; each child that ends admits the next ones its slot frees, in
  item order, in the transaction that ends it, and asks for exactly their jobs after commit
  (`enqueueAdmittedChildren`). A claim takes an admitted child without reading its siblings, and
  settles one not admitted, or whose parent has ended. A child not admitted holds no place in its
  key's line, and a key's line is ordered `(queued_at, item_index, id)`, so a child with its own
  `.concurrency()` key never waits on a sibling that waits on it.
- **Waking the parent.** In pg, the node's row counts its children not ended and its admitted ones
  not ended (`children_active`, `children_admitted`). A child's end takes them down under the row's
  lock, at READ COMMITTED asked for explicitly, so the next end waits for it and reads what it
  wrote; at a stricter level it fails rather than miscounts. The last one makes the parent due
  (`wake`, which a parent still running keeps for its park). The park counts again under the run's
  lock (`alongside`). A parent also parks with a wake time 15 minutes out, a last resort.
- **Resuming.** A resume takes the node back to running, as for a step's attempt, and the node runs
  again: it reads the count, never the items, and finishes or parks again.
- **Cancel.** A run that fails or is cancelled with children still active asks for its resume job
  (`wakeAfterWorkflowRunEnded`). Its delivery ends a batch of them (`cancelWorkflowChildren`,
  1,000 at a time) and asks again while some are left; each child it ends asks for its own, so a
  tree ends a level at a time, on workers, never in a request. The runs pass ends what a crash left
  (`children.listOrphaned`), and re-asks for admitted children without a job.
