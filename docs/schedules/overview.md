# Schedules

Schedules start syncs, pipelines, and workflows on a timer or in response to an event.
Define and export them from `schedules/`, then attach them to work with `.when(...)`.

## Run on a timer

Use `defineSchedule()` with a five-field cron expression:

```ts
// schedules/invoices.ts
import { defineSchedule } from "@sixb/core"

export const hourlyInvoices = defineSchedule("hourly-invoices").cron("0 * * * *", {
  timezone: "Europe/Paris",
})
```

The fields are `minute hour day-of-month month day-of-week`.

| Expression | Runs |
| --- | --- |
| `*/5 * * * *` | Every five minutes |
| `0 * * * *` | Every hour |
| `0 8 * * 1-5` | Weekdays at 08:00 |
| `0 0 1 * *` | The first day of each month at midnight |

Set an IANA timezone for predictable local times. If omitted, Sixb uses the project's
[`timeZone`](../runtime/overview.md#language-and-time-zone), which defaults to UTC. Invalid cron
expressions and timezones fail at definition time.

## Attach to work

Pass the schedule to a sync, pipeline, or workflow with `.when(...)`:

```ts
// syncs/invoices.ts
import { defineSync } from "@sixb/core"
import { erp } from "../connectors/erp"
import { invoices } from "../datasets/invoices"
import { hourlyInvoices } from "../schedules/invoices"

export const importInvoices = defineSync("import-invoices")
  .when(hourlyInvoices)
  .from(erp)
  .read((client) => client.listInvoices())
  .intoDataset(invoices)
```

A schedule does nothing until attached. IDs must be unique. When a target has multiple schedules,
any one can request a run.

## Run now

Run a cron schedule now, as its next occurrence would:

```bash
sixb schedules run hourly-invoices
```

| | |
| --- | --- |
| Who may | Someone signed in with [`can.manage(project.source)`](../auth/authorization.md), who may also run every sync, pipeline and workflow the schedule starts |
| From code | `sixb.schedules.run("hourly-invoices")` |
| API | `POST /api/schedules/:scheduleId/runs` |

It starts the same runs as the schedule's clock would, not runs as you: a sync of personal accounts
reads every member's account, and a workflow starts with no requester. So it takes managing the
project's source, besides the run grants.

An event schedule, or one attached to nothing, is refused. On a [branch](../deployment/branches.md),
so is a schedule that starts a sync of connected accounts: they stay in production.

## See what is scheduled

**Console › Schedules** lists every schedule with what it starts, when it is next, and how the runs of
what it starts went over the last 24 hours. `GET /api/schedules`, or `listSchedules()` from
`@sixb/client`, returns each schedule's trigger, what it starts and its next time. Someone who doesn't
manage the project's source gets the schedules that start something they may run.

## Triggers while a run waits

A sync or pipeline reads its sources when it starts, so one run covers every trigger that arrives
before it starts:

| When a trigger arrives | What happens |
| --- | --- |
| A run is waiting to start | The trigger joins it; no new run is queued |
| A run is running | One new run is queued; later triggers join it |

A joined run shows the trigger that queued it. A trigger delivered again, as after a restart, gets
the run it joined back and queues nothing. A workflow's triggers queue a run each, unless the
workflow joins the runs of one key with
[`.concurrency({ key, join: true })`](../workflows/concurrency.md#join-a-run-that-has-not-started):
a trigger then joins the run of its key that has not started.

## Run on an event

Use `.on(...)` to select a typed event. Object and link events can also have a `.where(...)`
condition on the object's or link's properties:

```ts
// schedules/invoices.ts
import { defineSchedule, events } from "@sixb/core"
import { Invoice } from "../ontology/invoice"

export const highValueInvoice = defineSchedule("high-value-invoice")
  .on(events.object(Invoice).created())
  .where((event) => event.object.p.amount.gt(500))
```

A condition is decided on the values the write left. On an update, it fires only when the condition
becomes true, so an invoice that stays above 500 does not fire again.

Attach it with `.when(highValueInvoice)`, just like a timer. For workflows that need input,
use `.when(schedule, mapper)` to map the event's ids into that input; a step reads the object's
values when it runs. See [workflow event schedules](../workflows/overview.md#start-a-workflow) for
an example.

You can also select link changes, dataset updates, sync or pipeline outcomes,
[member changes](../auth/members.md#react-to-member-changes) such as `events.users().joined()`, and
[connections](../connectors/authentication.md#react-when-someone-connects) such as
`events.connector(gmail).connected()`.
Conditions are supported on object and link events only.

`events.dataset(...).updated()` fires when a new version changes the dataset's rows or
[markings](../auth/markings.md), not for one that only records new input versions.

## Next steps

- [Syncs](../syncs/overview.md): Import data on a schedule.
- [Pipelines](../pipelines/overview.md): Transform datasets on a schedule.
- [Workflows](../workflows/overview.md): Coordinate steps and map events into workflow input.
