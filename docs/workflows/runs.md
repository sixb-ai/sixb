# How runs behave

A run is one execution of a workflow, with its input, each node's output, and its outcome. Sixb
keeps that record, so a run survives a crash, a deploy, or a review that takes a week.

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
finished. A step that was running when its worker stopped runs again from the start.

- An action node is recorded under its own run ID, so running it again returns its first outcome.
  Put what must happen once, such as sending an email, in an action node.
- A step that writes elsewhere, or requests another workflow, should be safe to run twice.
- A run whose worker stops five times before the run can move on ends `failed`. Each wait starts
  that count over.
- An error thrown by a step fails the run at once. It is not retried.

## Waits

An [intervention](interventions.md) or an AI task frees the worker while the run waits. Once the
review is submitted, or the task answers, the run is due and resumes on the next free worker.

- If the resume request is lost, Sixb finds the due run within about a minute and resumes it.
- A run still not resumed a week after it was due ends `cancelled`: what it would do next, such as
  sending an email, is too late by then.
- A run that can no longer resume ends `failed`, and its error names the node. This happens when a
  deploy changed the workflow so that what the run stored no longer fits, such as a review response
  without a field the new response requires. See
  [Change a workflow while runs wait](overview.md#change-a-workflow-while-runs-wait).

## Cancel a run

Cancel a queued, running, or waiting run with `POST /api/workflow-runs/:runId/cancel`, or with
`cancelWorkflowRunMutation()` from `@sixb/client/hooks`. The run ends `cancelled`, with its pending
review or AI task.

A step that is already running is not interrupted: what it does on its way happens. Its output is
not recorded, and no later node starts.
