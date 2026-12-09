# How runs behave

A run is one execution of a workflow, with its input, each node's output, and its outcome. Sixb
keeps that record, so a run survives a crash, a deploy, or a sleep that lasts a week.

## One run per run ID

Pass a `runId` to start a run at most once:

```ts
await sixb.workflows.request(invoiceReminder, {
  input: { invoice },
  runId: `invoice-reminder:${invoice.primaryId}`,
})
```

| Request | Result |
| --- | --- |
| A new `runId` | A new run, `created: true` |
| The same `runId` and input | The existing run, whatever its status, `created: false` |
| The same `runId`, another input | An error |

Without a `runId`, every request starts a run. A schedule gives each event its own run ID, so an
event delivered twice starts one run.

## Steps run at least once

A run outlives its worker. After a crash or a deploy, it resumes at the first node not recorded as
finished. A step that was running when its worker stopped runs again from the start, and a step
that throws runs again too (see [Retries](#retries)).

**What must not happen twice gets its own node.** An action node is recorded under its own run ID,
so running it again returns its first outcome: put sending an email in an action node, not in a
step. A step that writes elsewhere, or requests another workflow, must be safe to run twice.

A run whose worker stops five times before the run can move on ends `failed`. Each wait starts that
count over.

## Retries

A step that throws tries again, up to 3 attempts in all. The first wait lasts 1 to 2 s, the second
4 to 8 s, and each next one 4 times longer, at most 5 minutes: each is between half and all of its
nominal 2 s, 8 s, 32 s…, at random, so steps that failed together don't retry together. A wait of
10 s or more frees the worker: the run waits, and resumes when the next attempt is due. Every
attempt gets the input the step's mapper returned for the first one.

```ts
export const classify = defineWorkflowStep("classify", { retry: { attempts: 5 } })
```

| Option | Default | |
| --- | --- | --- |
| `retry.attempts` | `3` | Attempts in all. `1` turns retries off. |
| `retry.backoffMs` | `2_000` | The nominal wait before the second attempt. |
| `retry.maxBackoffMs` | `300_000` | The longest wait, at most 100 years. |

A step is not retried, and fails the run at once, when its error says another attempt cannot help:

- its input does not match what it declares;
- anywhere in its causes, a Sixb error whose [code](../errors/overview.md) is not retryable, such as
  `branch.refused` or `internal.unexpected`;
- anywhere in its causes, an [action](../actions/overview.md) run that failed for a reason that is
  not retryable: every failure but `action.read_conflict` and `action.run_in_progress`, including
  an action whose handler threw and `action.timeout` (its writeback may have landed);
- a `WorkflowStepError` thrown with `retryable: false`. With `retryable: true`, the step retries
  whatever the cause.

```ts
import { WorkflowStepError } from "@sixb/core"

throw new WorkflowStepError("The thread has no messages.", { retryable: false })
```

Action nodes and AI tasks are not retried.

Each attempt gets `attempt` (from 1) and `attemptKey`, `<runId>:<nodeKey>:attempt:<attempt>`. The
key stays the same when a stopped worker's attempt runs again, changes with each retry, and is never
the ID of another record of the run. The run ID you give what a step requests decides how often it
happens:

| Run ID of what the step requests | A crash, then the same attempt again | A retry |
| --- | --- | --- |
| `` `${runId}:${nodeKey}:file` `` (stable) | Gets the first request back | Gets the first outcome back, a failure included |
| `` `${attemptKey}:file` `` | Gets the first request back | Requests again |

So `attemptKey` makes it happen once per attempt, not once per run. What must happen once whatever
the retries belongs in an action node, or in a step with `retry: { attempts: 1 }`.

The run page shows the attempt a step is on, the errors of its earlier attempts, and when the next
attempt starts.

## Time limits

A step has no time limit unless it sets `timeoutMs`:

```ts
// At most 2,147,483,647 ms (about 24.8 days), the longest timer the runtime keeps.
export const classify = defineWorkflowStep("classify", { timeoutMs: 2 * 60_000 })
  .input({ thread: ref(EmailThread) })
  .output({ kind: "string" })
  .run(async ({ input, signal }) => {
    const body = JSON.stringify({ thread: input.thread.primaryId })
    const response = await fetch(classifierUrl, { method: "POST", body, signal })
    return { kind: await response.text() }
  })
```

- At the deadline, `signal` aborts and the attempt fails with `workflow.step_timeout`, which is
  retried like any other error.
- From then on, every call through that attempt's `sixb` throws, and through what it got from it
  before, such as a connector's client: code that ignores `signal` cannot write anything more. A
  call it started before the deadline finishes.
- Pass `signal` to what the step waits on, such as `fetch`, so it stops working too.
- An `AbortError` the step throws itself, from an `AbortController` of its own, is retried like any
  other error. Only the worker stopping keeps an attempt from counting.

## Sleep

`.sleep()` pauses the run without holding a worker. The run survives a deploy while it sleeps, and
the next node receives the output of the node before the sleep.

```ts
export const followUp = defineWorkflow("follow-up")
  .input({ thread: ref(EmailThread) })
  .then(sendQuestion)
  .sleep(2 * 60 * 60_000) // two hours
  .then(checkForAnswer)
  .sleep(({ steps }) => ({ until: steps.checkForAnswer.remindAt }))
  .then(sendReminder)
```

- `.sleep(ms)` sleeps for a duration, at most 100 years; `.sleep(({ input, steps }) => ({ until }))`
  until a `Date` or an ISO 8601 time with its offset, such as `"2026-11-30T14:00:00Z"`. A time
  without an offset fails the run, since each worker would read it in its own timezone. The time
  is computed once, when the run reaches the sleep.
- A time already past does not pause the run.
- A sleep is named `sleep`, then `sleep-2`, and so on, on the run page.

## Upgrading

Steps retry by default, 3 attempts in all:

- A step that writes something and then throws writes it again on its next attempt. To make it
  happen once, put it in an action node, or turn retries off for the step with
  `retry: { attempts: 1 }`. A stable run ID for what the step requests replays its first outcome,
  a failure included, on every retry; `attemptKey` requests again on each one.
- A step that throws fails its run after its last attempt, up to about 10 s later than before. One
  that polls until something is ready, then throws, polls up to 3 times as long.
- Code that reads `workflow.run.node.*` events or node runs sees `sleep` as a node type, and
  `sleep` and `retry` as reasons a run waits.

## Waits

An [AI task](overview.md#add-an-ai-task), a sleep, a step's next attempt or the
[runs a workflow starts](children.md) free the worker while the run waits. Once the task answers,
the time comes, or the last child ends, the run is due and resumes on the next free worker.

- The run emits `workflow.run.waiting` when it pauses and `workflow.run.resumed` when it goes on.
- If the resume request is lost, Sixb finds the due run within about a minute and resumes it.
- A run still not resumed a week after it was due ends `cancelled`: what it would do next, such as
  sending an email, is too late by then.
- A run that can no longer resume ends `failed`, and its error names the node. This happens when a
  deploy changed the workflow so that what the run stored no longer fits, such as an AI task's
  output without a field the new output requires. See
  [Change a workflow while runs wait](overview.md#change-a-workflow-while-runs-wait).

## Cancel a run

Cancel a queued, running, or waiting run with `POST /api/workflow-runs/:runId/cancel`, or with
`cancelWorkflowRunMutation()` from `@sixb/client/hooks`. The run ends `cancelled`, with its pending
AI task; the runs it started end shortly after, on a worker (see [Cancel](children.md#cancel)).

A step that is already running is not interrupted: what it does on its way happens. Its output is
not recorded, and no later node starts.

A run of a workflow a deploy removed stays readable, drawn from the version it ran, and can still
be cancelled. Console › Workflows lists the ones still in progress.

## Retry a failed run

A failed run can start again where it failed, once what made it fail is fixed: a deploy that fixes
a step, a provider back up. The nodes before it keep what they did and don't run again.

```ts
await sixb.workflows.runs.retry(runId)
```

The same from the Console's run page, `POST /api/workflow-runs/:runId/retry`, or
`sixb workflow-runs retry <run-id>`.

- The run keeps its run ID, its input and who requested it. It is queued again, behind the runs
  already waiting under its [concurrency key](concurrency.md).
- It restarts at the node that failed, on that node's next attempt: a step gets all its attempts
  again, and an action node requests its action afresh, under
  `<runId>:action:<nodeIndex>:attempt:<attempt>`. A run that failed before its node started, such
  as on a mapper that threw, restarts at that node.
- A [`.forEach()`](children.md) keeps the runs that succeeded and starts the failed items again, as
  new runs; a `.then(childWorkflow)` starts a new run of its child. Their IDs carry the attempt:
  `<runId>:workflow:<nodeIndex>:attempt:<attempt>`, then `:<item>` for an item. A child you
  retried on its own while its parent restarts keeps its item, and is not started again.
- It runs on the workflow as deployed now, which must still fit what the run did: each node it ran
  at the same position, with the same kind, id and key. Its stored outputs are checked again as it
  restarts.
- Retrying needs the right to start the workflow. Your session's activity records the retry.
- Retry once every worker runs a release that has retries. A worker of an earlier release that
  takes a retried run ends it `failed`, with `internal.unexpected`, without running anything twice:
  retry it again once the deploy is done.

A retry is refused, with a reason, when:

| Reason | |
| --- | --- |
| `not_failed` | The run is not failed: it is queued, running, waiting, succeeded or cancelled. |
| `workflow_removed` | A deploy removed the workflow. |
| `workflow_changed` | A node the run ran has moved or changed since. |
| `agent_step` | It failed at an AI task: request a new run instead. |
| `parent_ended` | It is a child run whose parent no longer waits for it: retry the parent. |
| `parent_busy` | Its parent's step is starting or ending its runs: try again in a moment. |
| `replaced` | A retry of its parent already started another run in its place. |
| `children_active` | The runs it started are still stopping: try again in a moment. |
