# @sixb/orchestrator

Routes runtime events to primitive dispatchers, and repairs what that path can lose. The process
also hosts all of a project's upkeep, on one [maintenance loop](#maintenance-loop).

## Delivery contract

Schedule, dataset, sync, pipeline, and workflow routes consume the project's event log. An event is
read until everything it starts was dispatched or dropped: at least once, across stops and crashes,
while the log keeps it (two days by default).

Each routed primitive uses its Core-owned dispatcher to persist the execution and its queued run in
one transaction. The run is the work: a worker claims it from the run table. Replaying the same
dispatch finds the run it created, under the same identity; it does not restart a running or
terminal run.

A Sync or Pipeline dispatch whose own run does not exist yet joins a run of the same Sync or
Pipeline that is still queued; it queues its own run only when none waits. A queued run reads the
latest inputs when it starts, so it covers the trigger. The join is recorded, so a replay finds that
run whatever became of it. Workflow dispatch never joins: each run carries its trigger's input.

A `queued` run is ready: the next claim takes it, unless it has waited a week. The sweeper ends
that one instead of running it a week late.

## Reading the log

The orchestrator is one named reader of the event log (`DomainEventService.readAs` in
`packages/core/src/events`), with one lane for each thing it starts: `pipeline:daily-sales`,
`workflow:welcome`, `sync:orders`, `projection:invoices` (`lanesOf` in `compile-routes.ts`).

```text
                 ┌─ pipeline:daily-sales ── 20,000 events behind, one dispatch after another
event log ───────┼─ workflow:welcome ────── up to date
                 └─ sync:orders ─────────── retrying since the last outage
```

- **A lane reads the events that may start its target**, whatever their types, in the log's order, and
  dispatches them in that order. Only a dispatch that has to be retried, as during an outage, loses
  its turn: later events pass it. A target that is slow, or that keeps failing, holds back itself
  alone.
- **Storage keeps the place of each lane**: after the last event of which nothing is left to do.
  They are written together, once a second at most.
- **A restart goes on from there.** It reads again what the last process had not finished with, jobs
  in retry included, and up to a second of what it had: dispatching twice is safe.
- **A new lane starts at the end of the log.** A target a deploy adds therefore starts with the next
  event, not two days back. One a deploy removes is forgotten when the orchestrator starts, and so is
  every lane of a project whose events start nothing.
- **The places are recorded before the maintenance loop starts**, so what the first passes log is
  read.

Lanes that keep up share one read of the log. One that falls behind reads it alone until it is back.

`storage.events.readers.lag` measures from the lane furthest behind, which is how `/api/status` and
the Console say how late the orchestrator is, for what, and since when.

The log's size limit spares what a lane has not read. Past two days, or eight times that limit, it
forgets it all the same: an unread backlog must not fill the disk of the project's database.

## Dispatching

A lane hands over a batch of events, and waits for the handler before it reads the next. Each job of
the batch is dispatched on its own (`job-dispatch.ts`):

```text
batch → one attempt per job, in order → next batch
              failure → job leaves the line → retry beside it → dropped and reported
```

The unread backlog stays in the log instead of a chain of pending application promises. A target has
one dispatch in hand at a time, retries included: whatever hangs in it, such as a wait for a lock,
holds one database connection, and the other targets go on. A dispatch still running after 30
seconds counts as failed, and the next one waits until it really ends.

The line and the retries take turns, so a job that fails costs those behind it, all of its own
target, one attempt at a time. What happens next depends on the failure:

| Failure | Examples | Then |
| --- | --- | --- |
| About this event | A mapper that throws or returns no object, a workflow input that fails validation, a run that exists with another payload | Reported and dropped at once. The same event would fail the same way |
| Anything else | PostgreSQL, a hung call, `storage.unavailable` | Retries beside the line, from 250 ms doubling to 10 s, for as long as it takes |

The runs of a workflow are the exception to one job at a time: where the storage can queue a batch
(`dispatchMany`), they are admitted in one transaction, up to 100 at once. A run that fails its
checks fails alone; a batch that fails as a whole is dispatched again one job at a time. Either way,
runs sharing a concurrency key start in the order they were dispatched: each is queued at a later
millisecond than the one before it.

The dispatchers decide what counts as the first kind: a framework error that is not retryable, or
their own validation errors. Mapper and selector code is wrapped so that whatever it throws counts
as a failure of the event. Everything else is unclassified, because a driver's error says nothing
about what it means, and an unclassified failure retries: a defect then keeps a job retrying where
an outage would, but it shows, and a dropped trigger would not. After five minutes a retrying job
is reported once as `orchestrator.dispatch.failed` with `dropped: false`.

Past 64 jobs in retry, a lane waits for one to end, so a long outage leaves its backlog in the log
rather than in memory.

A stop abandons the retries, and what is left of the batch in hand. Both count as unfinished, so the
next process reads them again.

What can still be lost:

| Case | Lost | What repairs it |
| --- | --- | --- |
| A failure about one event | That trigger, reported with `dropped: true` | Nothing: it is a defect to fix |
| A cron occurrence that falls while no orchestrator runs | That occurrence: it was never logged | The next one |
| Storage down when a cron occurrence is due | All but the one in hand: the `cron` pass retries that one until storage accepts it, then counts on from then | The next occurrence |
| An outage, or a stop, longer than the log's retention | What retention dropped, reported as `orchestrator.events.missed` for each target, once per gap | Projections and `dataset.updated()` pipelines: their passes. Otherwise nothing |
| A backlog over the log's byte limit for unread events (2 GB by default) | The same, for the targets that are behind | The same |
| A worker that dies holding a run | Nothing: the run is a row | The next claim takes it once its lease lapses. A sync, pipeline or workflow run lost for a week ends `cancelled` instead: the `runs` pass ends it. A projection run never does: a newer dataset version supersedes it |
| A run of an older version whose worker is gone | The rest of that run, which ends `cancelled` after 24 h | The `runs` pass ends it. For `dataset.updated()` pipelines a cancelled run does not count as having read, so the `triggers` pass fires again |

Projection admission has an event path and a recovery path:

```text
dataset.version.committed --> ProjectionRunDispatcher -> durable execution + run
lake change feed + startup lookup ---^
```

Both call the same `ProjectionRunDispatcher`, which derives the same deterministic run ID. The run
owns the pinned dataset version and Projection identity, and a projection worker claims it from its
table.

The event is written with what records the commit: a sync's or a pipeline step's finished run, or,
for ingested changes, before the flush lets its batch go. A process that stops after the lake commit
leaves that run or batch to the next claim, which finds the version and writes the event then. It
is lost only when the log's retention overtakes the reader, and the `projections` pass repairs
that. Its cost follows what changed, not the length of the lake's history:

- On start it looks up the latest data-bearing version of every projected dataset. That covers
  commits made while no orchestrator ran and projections the deployment added or revised.
- Every 30 seconds after that, one pass:
  - reads the lake's change feed (`LakeStorage.listLatestVersionsSince`) and dispatches the newest
    data version of each changed dataset. Idle, that is one catalog query, shared with the
    `triggers` pass: both read through one `LakeChangeFeed`;
  - looks up directly each projection whose dispatch failed, until it succeeds.

A queued run needs no repair: it waits in its row for the next claim. Runs admitted under an
earlier projection revision are left alone; the start-up lookup admits the current one.

The live event path, not the interval, sets normal projection latency. The interval bounds only
how long a lost event waits for repair.

## Lost dataset triggers

A pipeline on `events.dataset(x).updated()` can miss `dataset.version.committed` the same way a
projection can. Pipelines admit no run per version, so the `triggers` pass asks a different
question: does the dataset hold a change the pipeline's last run did not read?
`pipeline_step_runs.inputs` holds what a run read, so the answer needs no record of its own.

| Last run | Then |
| --- | --- |
| Queued or running | Nothing yet. The trigger stays unsettled, because the run may have read before the change |
| Failed | What it read counts as read, so a failure is not retried |
| Cancelled | Does not count: the run before it decides, and with none, it fires. A worker stopping cancels nothing: a run is cancelled by a decision, or by the `runs` pass when its older version's worker is gone |
| None | Nothing: a first run stays the user's or the next event's call |

- A change is the newest version that would fire `updated()`. A later version that changed nothing
  does not hide it, so the check reads past such versions.
- A run that has no step on the dataset, because it failed first or because the dataset is no input,
  covers the versions that existed when it started.
- A change younger than one interval is left to its event, as long as every change the last run did
  not read is that young: a dataset that changes every few seconds always has a fresh one.
- A run that ended `pipeline.inputs_not_ready` runs again once each input it missed has a version: at
  the next pass, unless one of them triggers the pipeline and its event may still be on its way.
- A dispatch goes through `PipelineRunDispatcher`, so it joins a run that is still queued.
- A run whose worker died stays active here, and the next claim takes that same run, so the two
  never start a second one. If the `runs` pass ends it instead, it is cancelled, which fires once.

An idle pass reads the shared feed and looks at no pipeline. The triggers of a dataset that moved
cost one read of its latest version, one read of the latest runs and one of their steps, whatever
the number of pipelines. Only a fresh change no run read costs one more: its dataset's versions.
Every trigger starts unsettled, so a start pays one lookup per triggering dataset, and the cursor
stays in memory.

Syncs and workflows have no such pass. A sync records no input and a workflow's input comes from
the event itself, so neither keeps what the rule needs.

## Maintenance loop

`startOrchestratorRuntime` in the CLI runs one `MaintenanceLoop`, with or without routes: every
project commits events. Its passes never wait for each other, and each has its own budget and its
own failure count. See `packages/core/docs/runtime-lifecycle.md`.

| Pass | When | Does |
| --- | --- | --- |
| `ontology` | 60 s | Dispatches pending vector indexing, and purges superseded sources, abandoned uploads and expired grants. Every 10 minutes, trims the event log and what runs logged |
| `cron` | Each occurrence, to the second | Appends `schedule.triggered`, which the direct route consumes like any other event. An occurrence storage refuses fails the pass and is retried every 10 seconds |
| `projections` | 30 s, with projection routes | See above |
| `triggers` | 30 s, with dataset-triggered pipelines | See above |
| `ingest` | 30 s, when a dataset can be ingested | The only part of ingestion here, and a safety net: `ingest` asks for its own flush, and asks again when a request stays open for 30 s. Asks for the `dataset.ingest.flush` job of every dataset whose deliveries wait with no flush holding it, keyed by the request the inbox holds, so a request that has a job asks for nothing more. Reports a dataset nothing wrote for 10 minutes, once per stall, as `dataset.ingest.flush.failed`, and purges refused deliveries after a week |
| `runs` | 30 s, with syncs, pipelines, workflows or projections | The one sweeper, `endLostRuns`: ends the runs no claim should take, see [run recovery](../core/src/workers/README.md#runs-no-claim-should-take). Idle, that is one query per primitive through its status index, reading no finished run |
| `agent-liveness` | 30 s, with agent storage | `repairAgentLiveness`: ends turns and children whose lease lapsed, cancels children whose parent ended, and ends lapsed computer sessions, saying their computers went offline. Runs whether or not an agent worker does: a runner on a computer has none behind it |
| `agent-work` | 30 s, with agent storage | `repairAgentWork`: repairs held calls and thread inboxes, and asks to index conversations behind. Apart from `agent-liveness` because a held call runs its action, which can take minutes |
| `lake-retention` | Each `cleanupEvery` from the epoch, when retention runs on its own | Asks for a `lake.retention` job, keyed by the interval's start. A lake worker runs it: one slow catalog write here would stall the project's other upkeep |

A second orchestrator is harmless: both append each cron occurrence, and `occurrenceKey` as the
idempotency key lets the log keep one. Both read under the same names, so both dispatch the same
events, and the runs they admit have the same ids. `sixb deploy` runs one.

The loop writes a heartbeat to storage, which is how `/api/status` in another process knows it runs.
Each owner has its own row: the orchestrator's decides whenever one exists, so a server embedded with
`createSixbServer` cannot speak for an orchestrator that died. A project that drops its orchestrator
for an embedded server keeps a stale row, and reads `degraded`, until that row is deleted.

## Usage (co-hosted in `sixb dev`)

When `cohostWorkers` is enabled, `sixb dev` automatically compiles routes from registered syncs,
pipelines, and projections, starts the orchestrator and co-hosts available workers. No manual wiring
is needed.

## Standalone deployment

In production the orchestrator runs as its own process via `sixb serve orchestrator`, pointed at
shared durable providers. In local development it is co-hosted within `sixb dev` alongside the
workers, so no manual wiring is needed there.

## Limitations (V1)

- The `projections` pass repairs a missed dataset event by admitting the latest data-bearing
  version. It is not an event replay log and does not materialize every intermediate version.
- The change-feed cursor is process memory, so each start pays one latest-version lookup per
  projected dataset before it tails the feed.
- Batches are bounded in record count, not a process-wide byte budget. The runs a batch queues
  and the memory used to execute them are separate from it.
- **No dynamic routes**: adding syncs, pipelines, or projections after startup requires a restart.
- Event schedules use the registered event selectors (including object, link and Action
  events); this change does not introduce new selector kinds.
