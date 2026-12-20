# Execution model

For contributors working on Sixb internals. Application setup and usage are documented in the
[public documentation](../../../docs/README.md).

## Execution model

This is the core production data flow. Everything asynchronous in Sixb moves
through it:

```txt
event  ->  orchestrator  ->  dispatcher  ->  execution + queued run  ->  worker  ->  event
```

1. Something produces a [domain event](../../../docs/websockets/overview.md#domain-events) — a sync finishes,
   a dataset version is committed, or a schedule triggers.
2. The **orchestrator** subscribes to events, matches each against compiled
   routes, and delegates to the primitive's Core dispatcher.
3. The **dispatcher** persists the immutable execution and the queued run in one transaction.
4. A **worker** claims the run from its table, restores the stored execution, and advances the
   durable run lifecycle.
5. The worker emits a finished event, which can drive the next step (for example
   `sync.run.finished` -> a projection run).

The orchestrator subscribes only to the event types its routes need, and fan-out
(one event -> several runs) is best-effort: a failure queuing one run never
drops its siblings.

Requesting an [action](../../../docs/actions/overview.md) skips the whole model: the
requesting process creates the run's execution, executes the run, records it once when it
ends, and returns that record. A run emits no event of its own.
A run that commits edits is recorded in the same transaction as its edits. Its effects run
after the record is returned. A process that stops gracefully refuses new action requests and
waits up to 65 seconds for those it runs and their effects; one that crashes leaves no record
of the runs it was executing, with nothing to resume them.

Posting a message to an [agent](../../../docs/models/built-in-agent.md) thread skips the
orchestrator and writes a queued turn, which an agent worker claims, while the API can queue a
sync, pipeline, or workflow run on demand. These still flow through the run/worker
half of the model.

### Workers

Sync, pipeline, workflow and projection workers claim queued runs straight from their run records
in `storage`, and agent workers claim queued turns and workflow agent nodes from theirs. A waiting
workflow run is claimed again once it is due: its agent step or its children answered, or its sleep
or a step's next attempt came round.

| Worker       | Claims from                                   | Queued by                                                             |
| ------------ | --------------------------------------------- | --------------------------------------------------------------------- |
| `sync`       | sync run records (storage)                    | orchestrator (sync triggers), or API run-request                      |
| `pipeline`   | pipeline run records (storage)                | orchestrator (pipeline triggers), or API run-request                  |
| `projection` | projection run records (storage)              | orchestrator, on `dataset.version.committed`                          |
| `workflow`   | workflow run records (storage)                | orchestrator (scheduled), or API run-request                          |
| `agent`      | agent runs and workflow agent nodes (storage) | a posted agent-thread message; the workflow worker, for an agent step |

One run of a sync, of a pipeline, or of an object or link projection runs at a time, however many
slots its workers have: the next one waits, queued, for the running one to end. Runs of different
ones go side by side, and so do a workflow's, unless it sets a concurrency key.

Actions have no queue and no worker.

#### Concurrency

Each worker claims as many runs as it has slots. A flag or `SIXB_<TYPE>_WORKER_CONCURRENCY` sets
them; otherwise `sixb serve worker` and `worker-group` use:

| Worker | Slots | Why |
| --- | --- | --- |
| `pipeline`, `sync` | the lake's operations (`lakeStorage.maxConcurrentOperations`) | Their runs end in the lake, where more of them would mostly wait |
| `workflow` | the storage's operations (`storage.maxConcurrentOperations`, a PostgreSQL pool's connections), less 2 | A run waits on storage, not on a core. The 2 are what writes never take: a connection for short work such as claims, and a place for reads that scan |
| `projection` | half of the workflow slots, at most 2 per core | A run reads and compares on a core, then keeps two chunk commits in flight, each on a connection |
| `agent`, `lake`, `render` | the worker's own default | |

A provider that names no limit runs one operation at a time, as SQLite does: its projections and
workflows keep one slot. Slots may add up to more than the pool: it bounds what the database sees,
and the rest waits in the process. Lease renewals never wait there, on connections of their own.

The lake sizes its operations from the cores and memory the process may use
([`@sixb/core/internal/machine`](../../core/src/machine/index.ts)): its cgroup's limits when it has
some, else the host's cores and a share of its memory. `sixb dev` uses each worker's own default.

### Run records

Every queued execution writes a durable **run record** to `storage`, so progress
survives restarts and is visible in the app's [Observability](../../../docs/apps/overview.md#observability) pages. A
run moves through the same lifecycle across primitives:

| Status      | Meaning                                         |
| ----------- | ----------------------------------------------- |
| `running`   | claimed by a worker                             |
| `succeeded` | completed and committed                         |
| `failed`    | errored; recorded with the failure name/message |
| `cancelled` | ended by a decision, never by a worker stopping |

An action run has no lifecycle in storage: the request that runs it is its only state while it
executes, and its record is written once, `succeeded` or `failed`, when it ends. Only the outcome
of its effects is recorded later, on that record.

Run records carry the inputs, outputs, timing (`startedAt` / `finishedAt`), and
any error, so a run stays auditable after the fact.

### Durability under failure

Workers claim runs with a **lease** of one minute on the run's row, renewed while the run goes on,
so a worker that dies gives its run back within about a minute. On each outcome:

- **success** — the run records its outcome and lets the lease go.
- **execution error** — the run records its failure. An error that kept the run from recording
  its outcome hands it back instead, to be claimed again after a backoff, up to five attempts.
- **abort** (shutdown mid-run) — the run is handed back at no cost, stays `running`, and the next
  claim resumes it at once.

The orchestrator owns upkeep: immediate post-commit publication still runs in the process that
committed, while its maintenance loop performs durable outbox catch-up and retention every 60
seconds, fires cron schedules, and repairs lost triggers. Workers do not poll the outbox, and
no dedicated outbox process is required. Deployments with separate roles must run one orchestrator
per project, or none of that runs. An API embedded with `createSixbServer` runs the outbox catch-up
and retention itself.

Because run records live in durable, shared storage, a crashed worker
loses no work: the unfinished run's lease expires and another worker claims it
under a new execution token, so the old one can no longer write to it. What it
picks up depends on the primitive:

| Primitive | After a crash or a shutdown |
| --- | --- |
| Sync | Records a commit that landed, otherwise reads again from the last checkpoint |
| Pipeline | Resumes at the first step that did not commit; nothing is written twice |
| Projection, workflow | Resumes where its records say it stopped |
| Run of an older version | Left to its old worker for 24 h, then ends `cancelled` |
| Agent turn | Ends as interrupted: running it again would repeat its tools |
| Webhook | Runs again on the provider's next retry, once its 60 s lease has lapsed; a retry before that gets `503` |

Actions are the exception: with no run row to reclaim, an action whose process crashes
mid-run leaves no record, and requesting its `runId` again runs it again.

How this works is in [`packages/core/src/workers/README.md`](../../core/src/workers/README.md).
