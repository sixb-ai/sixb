# Workers

`Worker` supervises a loop. `RunClaimWorker` adds what a durable run needs on top: it claims runs
straight from their table, and the run survives the process that runs it. `JobWorker` does the same for work that belongs to no run, from
the `jobs` table. This file describes how.

## Run recovery

A run has to come out the same however many executions it takes. So every execution starts with one
claim, in the transaction that holds the run, and the run decides what happens (`planRunClaim`):

| Run | Claim | Execution |
| --- | --- | --- |
| `queued` | `started` | Starts it, under a new execution token |
| `running`, nothing holds it | `resumed` | Takes it up under a new token, one attempt further |
| `waiting` and due, nothing holds it | `resumed` | Takes it as it waits, for its resume (workflows only) |
| `running` or due, held | not taken | Left to its holder |
| `queued`, and a sibling must end first | not taken | Ready once the sibling ends |
| anything else | not taken | Nothing left to do |

Three things make that safe:

- **The token.** Every write to a run or its steps carries the token of the execution making it, and
  the store refuses a stale one. A worker that was only slow cannot write over the one that took its
  run.
- **The lease.** A run's `execution` holds a lease on the run row, renewed by its worker (see
  "Claiming from the run table"). A second claim can tell a live holder from a dead one, so it never
  fences out a healthy run.
- **The hand-back.** A worker that stops, or an attempt that fails, hands the run back
  (`handBack`), so the next claim does not wait out a lease nobody holds. If that write is lost,
  the lease runs out by itself. A worker stopped by a deploy hands the attempt back too; an attempt
  that failed stays spent.

A run that loses its worker stays `running`. `cancelled` is not what a stopped worker writes: an
abort signal means the execution ended, and says nothing about the run. A cancel is a decision
recorded on the run, by anyone and without a token, and the execution holding it finds out at its
next fenced write.

Attempts are counted on the run, never from how often a worker looked at it, so waiting spends
nothing. The claim past the fifth attempt still gets the run: it records what already happened, a commit
that landed above all, starts nothing new, and ends the run `failed` with the steps or nodes it left
running. It announces its `*.run.finished` like any other: schedules and the Console read that outcome.

### Claiming from the run table

Sync, pipeline, workflow and projection workers, and the agent worker for its workflow agent nodes,
each ask their store for the next run (`claimNext`), which takes the oldest ready run of the project
in one transaction: queued, running with a lapsed lease, or a waiting workflow run that is due, and
not held back by a hand-back's delay (`available_at`). Taking it is the same `planRunClaim` as above,
so a run taken twice is impossible rather than a duplicate to detect.

| | Where | Value |
| --- | --- | --- |
| Lease | the run row, on the store's clock | `RUN_LEASE_MS`, 60 s |
| Renewal | `renew`, from the worker | every 20 s |
| Giving up | the worker's own clock, from before the request that set the lease | 10 s before it ends |
| Hand-back after a failure | `available_at`, attempt stays spent | 1 s, doubling to 60 s (a projection's to 5 min, jittered) |
| Hand-back after a stop | lease ends now, attempt given back | none |

`keepLease` is the renewal and the giving up, shared by `RunClaimWorker`, `JobWorker` and the agent
worker; `holdClaim` holds one claimed run or workflow agent node through it. Storage renews only a
live lease under the same token, so a renewal that returns false means the run is no longer this
worker's: another claim took it, or its lease ended, or it was handed back. The execution aborts and
hands nothing back.

`ClaimWorker` is what the three share: the slots and the claim loop. Each says only what it claims
and how it holds it. A worker with nothing to take looks again when work may be ready (see "Waiting
for work"), or as soon as a run it held ends, since that may leave the next run of the same sync,
pipeline, or object or link projection ready. Only a telemetry projection's runs go side by side,
each appending its own version's readings.

A claim is bounded at 60 s: a database client can leave a query pending for good after its server
restarts. What a claim takes after that is held by no one: its lease lapses as a lost worker's does,
and `abandon` lets go of what it opened in the process, such as an agent turn's session. The writes
that let go of a claim (`handBack`, `retry`, `complete`) are bounded by a lease's length. Five claims that fail in a row restart the loop, and ten restarts in a row, each within a
minute of the one before, declare the worker unhealthy, which stops `sixb serve`. The slots belong to the worker, not to its loop: the
runs it holds go on under their leases while the loop restarts, so a 30-minute agent turn never keeps
the free slots idle once the database is back. `stop` and `drain` wait for them.

### Waiting for work

A worker that found nothing waits for the first of these:

| | Covers |
| --- | --- |
| A wake-up (`storage.wakeups`) | Work made ready by a write: a run, node, turn or job queued, handed back, due or admitted, and a run whose end lets the next of its sync, pipeline, projection or key start |
| When the next work is ready (`nextReadyMs`) | Work made ready by time, which no write announces: a lost worker's lease that ends, a retry's delay, a sleep |
| A look every 5 s | A wake-up that was lost |

After a wake-up, the next look comes a second later at most: another worker's claim may have held
what the first one passed over. A worker looks every second instead when `nextReadyMs` answers 0 or
less, for work that may be ready already, and when its storage has no wake-ups.

`announceReadyWork` announces the writes of the SQLite and in-memory stores, inside their own
process, and once a transaction commits. They hear nothing of another process, so they always answer
0: a worker starts its own process's work at once, and looks every second for the rest. PostgreSQL's
triggers announce to every process; see "Work wake-ups" in the `@sixb/pg` README.
`runWorkWakeupsContractSuite` holds the three to the same announcements. A claim or a renewal
announces nothing, or idle workers would wake each other for good.

### What each primitive supplies

`RunClaimWorker` is the mechanism for syncs, pipelines, workflows and projections: claim, lease,
hand-back, attempts.

| Primitive | Worker | Resume point | Lives in |
| --- | --- | --- | --- |
| Sync | `RunClaimWorker` | Its one commit: recorded if it landed, otherwise read again from the last checkpoint | `packages/sync-worker/src/run-sync-job.ts` |
| Pipeline | `RunClaimWorker` | The steps not on record as succeeded, found by step id | `packages/pipeline-worker/src/run-pipeline-job.ts`, `run-step.ts` |
| Workflow | `RunClaimWorker` | The first node not on record as finished; a due run, the node it waits on | `recoverRunning`, `createForResume`, `packages/workflow-worker` |
| Projection | `RunClaimWorker` | What its source already holds is skipped; telemetry from its checkpoint | `packages/projection-worker` |
| Agent turn | `AgentWorker` | None: ends `cancelled` with `finishReason: "interrupted"`, since a replay would repeat tools and bill the turn again | `endLapsedAgentRuns` |
| Workflow agent node | `AgentWorker` | Replayed from its prompt | `packages/agent-worker/src/workflow-node-execution.ts` |
| Webhook | None | Runs the handler again on the provider's retry, once its own lease lapsed; without one, ends `failed` | `canRetryWebhookRun`, `packages/core/src/webhooks/delivery-lease.ts`, `lost-runs.ts` |
| Action | None | None: runs inline, and writes its record once, when it ends | |

What stays specific, and why:

- **Workflows** wait on an agent step, a sleep, a step's next attempt or their children. A run parks
  in one transaction its token fences (`park`), which ends its execution, and whatever makes it due
  records `wake_at` in its own transaction (`wake`); a wake that lands while the run still runs is
  kept for its park on that node. A due run is ready: the claim takes it as it waits, and its
  resume checks the node it waits on before it moves the run on under the claim's token (`resume`).
  A resume that finds the run moved on hands it back. One that cannot succeed ends the run `failed`,
  naming the node. One that fails in a way a retry may fix is handed back with backoff, and after as
  many tries as a run gets the run ends `failed`. A run's `attempt` starts over at each park, so a
  workflow with ten agent steps is not ten attempts in. Everything that ends a wait, the resume
  included, takes its locks in one order: the agent step's row, the node, then the run.
- **Projections** fence every materializer commit with the token their claim made. An attempt reads
  its version again from the start, so a replacement run records when one reads past the last
  (`lastProgress`), and gives way or gives up only once it stops getting further
  (`replacement-stall.ts` in the projection worker): two attempts in a row that neither read further
  nor committed let a newer version's run take over; five over an hour end the run `failed`, reported
  once. The commit that closes its version, if it landed, still makes it `succeeded`. Telemetry runs
  retry without a cap: a batch waiting for the objects its readings name retries on purpose. A run
  whose projection changed since it was queued fails on its claim, with the identity it no longer
  matches; the projections pass admits a run for the current revision from the lake.
- **Agents** claim queued conversation turns with `claimNextAgentRun`, which starts the oldest one
  the cloud runs through the run session, under a lease on the run's own clock. A running turn is
  never claimed again: the orchestrator's `agent-liveness` pass ends a lost one, children and held
  approvals with it, once its lease lapsed. Turns and workflow agent nodes share the worker's slots, and its
  claims alternate between the two tables.
- **Webhooks** have no worker, so the API process renews a lease of its own while the handler runs:
  60 s, every 15 s, the numbers of a dataset flush. It survives three lost renewals, so a database
  blip does not run a live handler twice, and it ends well before most providers retry. A retry
  during the lease gets `503` with `Retry-After`, never `202`: the handler may still fail, and a
  provider stops retrying once it hears "accepted". A provider that never retries loses a delivery
  the process died on: the sweeper records it as `failed`, so it does not show as running for good. A
  run an older API started has no lease and is judged from when it started.

### A lake commit and its record

A commit and the record of it are not one transaction. A run writes its rows into a session no reader
sees, so before the commit there is nothing to undo, and after it the version exists whatever happens
to the run. Whoever takes over asks the lake: `findProducedVersion` looks up the version by
`producer.runId` (and `stepId`), the way an ingest flush finds its batch. It records the version with
its `dataset.version.committed`, in one transaction, so a version found again is announced then.

The version must still be there. Retention keeps every version back to the earliest commit a live
run or a flush in flight may have left unrecorded (`LakeRetention.keepVersionsForMs`), or a resumed run
would miss its own commit, and write it twice.

A commit can also land and answer with an error: a connection lost during `COMMIT`, or a query after
it. So any error once a run has reached its commit goes through the same lookup before anything calls
the run failed, and if the lake cannot say, the run stays open for the next claim to ask.

- A **sync** first stores what the commit will have read (`prepareCommit`). Otherwise a crash right
  after the commit would keep the rows and lose the checkpoint they advance, and the next run would
  read them again. Being a fenced write, this is also what stops a stale execution from committing.
  A sync that never prepared a commit has none to look for, however busy its dataset is.
- A plain write then commits against the version it read just before that (`guardLatestVersion`), and
  an execution that slept past its fence is refused. A merge already commits against its base, or
  rebases on source sequences. This guard, and not one run at a time, is what stops a stale process:
  a rule about runs says nothing about a process that already passed it, or about a run an older
  version left. A resumed run looks for its commit once more after taking the guard, so a commit it
  misses lands after the guard. If another writer wins that race, nothing was written, and the run
  goes round again.
- A **pipeline step** does the same: a fenced write just before the commit (`prepareStepCommit`), then
  the guard. A step that loses the guard to the commit it was redoing records that commit instead of
  failing. Steps are found on record by step id, so a deploy that moves a step does not run it again;
  a step the deploy removed ends `cancelled`.

### Cancelling a run

A person's cancel (`runs/cancel.ts`) ends a run whoever holds it, and must never end one whose rows
then land. That is what the write just before a commit is for: the cancel and it take the same row, so
one of them comes first.

| Run | While it reads or computes | Once its commit is prepared |
|---|---|---|
| Sync | `cancelled`; its commit is refused | `saving`: it is left to finish |
| Pipeline | `cancelled` with the step it is at; the steps before keep their versions | `saving`, until that step is recorded |
| Projection | `cancelled`; what it committed stays, as after a failure, and the next run goes on from there | `saving` only once its last commit landed |

- A run that prepared a commit stays `saving` while a later attempt reads again: the commit may have
  landed, and only that attempt finds out.
- The worker holding a cancelled run stops at its next renewal, at most 20 s later, or at its next
  fenced write. It says nothing: the run did not fail, and its lease was not lost.
- A cancel by a person carries `requested` in its failure's details. The `triggers` pass does not run
  such a pipeline again for what had changed by then. A run the sweeper ended does run again.
- A projection has no other way to start, so a cancelled run can be retried
  (`projections/run-retry.ts`).

### One run of a sync or a pipeline at a time

A checkpoint is one cursor, and two runs reading from it read the same rows. So a queued sync run
waits while another run of that sync is `running`, however that one is doing, and triggers that
arrive meanwhile join it. A sync of an OAuth connector runs once per
connection, with a checkpoint for each, and the rule still holds per sync: every connection's runs
commit to the one dataset, and a merge run's commit fails if anything committed since its read
began. A trigger joins only its own connection's queued run. `claimNext` skips a run whose sync has
another run held under a lease, and the check holds in the transaction that takes it (an advisory lock
on PostgreSQL). Datasets stay multi-writer, which is why this is a rule about
syncs and not about the dataset: guarding every sync from its start would fail it for any ingest that
landed while it read.

A **pipeline** keeps the same rule, for its outputs: each step commits against the version of its
output it found before it read its inputs. Of two runs at once, the second to commit would fail, and
when it was the one that had read the newest inputs, the output would stay stale. A trigger that
arrives while a run runs queues one more, which the next triggers join: it reads the newest inputs
once its turn comes.

The worker whose run ended claims again at once, and the end wakes the other workers. A sibling
whose lease lapsed holds nothing back: the next claim resumes it first, being older. Only a sibling
with an execution counts: an older version's run never promised this rule, so it holds nothing back,
as on that version.

### Runs of a workflow per concurrency key

`.concurrency({ key, limit, join })` is the same rule, per workflow and key, with a limit, and
decided the same way, in the claim:

- **Stored at request.** The key is computed once from the input and stored (`concurrency_key`); a
  workflow-wide limit stores `""`, no limit stores nothing. The claim reads the limit from the
  worker's definitions, so a deploy that changes it applies to runs not started yet.
- **Queued under the key's lock.** Storage gives a run the time it is queued at: now, or a
  millisecond after the last run its key has queued. The runs of a key start in that order, so they
  start as their requests committed, whichever processes sent them, and a batch's in its own order.
- **Claimed under the key's lock.** A queued run with a key starts only while fewer than `limit`
  runs of its key are `running` or `waiting`, or `queued` before it (oldest requested first, then by
  id). Counting the older queued ones is what keeps two runs claimed at once from both starting, and a
  younger run from overtaking an older one; the advisory lock on `(project, workflow, key)`
  serializes claims of one key with requests joining it.
- **Only a head with room is a candidate.** `claimNext` reads, for each key, the oldest queued run,
  and only while its key has room under the worker's limit. A full key's runs never take the place of
  a run that could start, and a run that ends frees its key for the next claim: no write has to touch
  the next run.
- **Joined at request.** With `join`, the request's transaction calls `oldestQueued`, which takes the
  same lock first: a request that finds nothing queues the run the next request joins, and no claim
  starts that run in between. Such a request runs at READ COMMITTED, asked for explicitly: the lock
  is the arbiter, and each read after it must see what the request before committed, where a
  snapshot (a server defaulting to REPEATABLE READ) would hide it and a serializable predicate
  read would conflict with the requests of other keys. It joins only a run no other run started: a
  parent's cancel takes its queued children, and a change that joined one would go with them. Nor
  does it join a run a claim would no longer start, lost for a week since its key last had room: the
  sweeper ends that run, as syncs and pipelines bound their joins with `queuedAfter`.
- **Joins are recorded.** A request that joins records its run id, input and provenance in
  `workflow_run_joins` in the same transaction. Its run id answers with the joined run from then
  on, so a trigger the orchestrator replays from its retained events, or a retried request, starts
  nothing, however long ago the joined run ended. A request of a workflow with `join` locks its
  run id first (`lockRunId`), so two requests for one id with different keys are admitted one
  after the other; a workflow without `join` skips it, its primary key dedupes, and a join
  workflow and a non-join one sharing an explicit run id can both answer it. Syncs and pipelines
  record theirs the same way (below).
- **What recovery sees.** A held run is not lost, so the `runs` pass doesn't list it: for each key
  it looks only at the oldest queued run, once nothing of its key is running or waiting, and counts
  from when the key had room (`roomSince`: the latest of its queue time and the last end in its
  key). Held runs neither use up the pass's limit nor go stale behind a long sleep, and
  `countLostRuns` doesn't count them.

### Joining a run that has not started

A sync or pipeline trigger, or a request for one connection of a sync, joins the oldest run of its
key that has not started (`admitRun`): the sync and connection, or the pipeline. The join is
recorded in the same transaction, under the request's own run id (`sync_run_joins`,
`pipeline_run_joins`), with who asked and through what. That id answers with the joined run from
then on, however long ago it ended: the orchestrator reads retained events again on every start, and
a trigger that joined would otherwise find nothing under its id and queue a run on every deploy.

A request that may join holds two advisory locks on PostgreSQL, in this order: its run id, so a
trigger delivered twice at once is answered once, then its key, so two triggers cannot each find
nothing and queue two runs. It runs at READ COMMITTED, asked for explicitly: after a lock, each read
must see what the request before it committed. Nothing is aborted, so nothing is retried. A request
that never joins takes no lock: the run's primary key decides between two of them. SQLite and the
in-memory store run one write transaction at a time and hold nothing.

Limitation: a caller that reuses a trigger's deterministic run id without joining can create a run
under an id a join already names; the later trigger is refused on provenance.

### Runs of an older version

A running run with no lease was started by a version that recorded none. A worker of that version may
still hold it during a rolling deploy, and nothing can tell. For `ORPHANED_RUN_AFTER_MS` (24 h from
its start) such a run counts as held: new workers leave it alone, and its old worker finishes it
without a token. After that no claim takes it, and only the sweeper ends it: `cancelled`,
with an error saying the worker was lost, so the trigger rule fires again.

Rows an older version left can be months old, since nothing swept them. Any sync, pipeline or
workflow run lost for a week ends the same way instead of going on, so a queued workflow does not
fire its side effects by surprise. A week is past any outage of the workers we mean to survive. A
projection run has no side effect to fear, and goes on however late. `sixb check` counts what will end before
the orchestrator starts.

### Runs no claim should take

No run needs anything to come back to it: the next claim takes a queued run, a running one whose
lease lapsed, and a waiting workflow run that is due. The orchestrator's `runs` pass is the one
sweeper (`endLostRuns`, every 30 seconds on its maintenance loop). It ends what SQL can decide, and
leaves the rest to the claim. Claims and the sweeper read one rule (`isLostRun`, and for a workflow
run with a key, from when its key had room): a claim takes no run the sweeper would end, so workers
back from a week-long outage do not start week-old runs before the sweeper's first pass. Nor does a
trigger join one: a join is kept for good, and that run never reads what the trigger was about.

| Run | Ends `cancelled` once | Left to |
| --- | --- | --- |
| Sync, pipeline, workflow | queued, or its lease lapsed, 7 days ago (`STALE_RUN_AFTER_MS`); running with no lease 24 h after its start (`ORPHANED_RUN_AFTER_MS`). `cancelLost` ends it only if it is still lost, with the row locked, and its running steps or nodes in the same transaction | the next claim, before then |
| Waiting workflow run | due 7 days ago (`listDue`), with what it waits for | the next claim of a worker that can resume it, before then |
| Workflow child | its parent ended and its cascade did not reach it (`children.listOrphaned`) | the parent's cascade (`endWorkflowRunChildren`, a bounded batch inline) |
| Projection | never here: a newer dataset version's run supersedes one that stopped getting further (`superseded`, on its claim), and a run stuck for an hour gives up (`failed`) | its claim, however long ago it was queued or its lease lapsed (`neverStale`): a late run only brings its objects to the version it was for, its source may hold part of its version, and a run whose commit landed must not fail |
| Webhook | its lease ended 10 minutes ago (`LOST_WEBHOOK_RUN_AFTER_MS`). It ends `failed` and retryable, not `cancelled`, as of when its lease ended | the provider's retry, before then and after |
| Agent turn | never here | the orchestrator's `agent-liveness` pass, which ends a lapsed turn `cancelled` (`interrupted`) with its children and held approvals, through a run session (`repairAgentLiveness`) |

It asks each store for those runs alone (`listLost`, `listDue`), from the
`(project_id, status, ...)` index: queued and running rows are few however long the history, so a
project with nothing lost reads no row, and live runs cannot use up its limit. Running runs come
first, because queued ones may only be waiting for a sibling. A run waiting on a person or an agent
step that is not done yet is never lost: it waits for as long as it takes.

### Limits

- Two executions asleep at once: if an attempt's commit lands after a later attempt prepared its own,
  the run records the later attempt's checkpoint with the earlier attempt's rows. It takes two
  processes paused for longer than a lease, each at its last moment.
- An old worker running for longer than `ORPHANED_RUN_AFTER_MS` after its version was replaced has its
  run cancelled under it.
- A commit that fails its reply while still landing, and becomes visible only after the lookup, reads
  as not landed. The lake answers `COMMIT` once it is durable, so this takes a lake that replies
  before its own commit is readable.

`runRunRecoveryContractSuite` in `packages/core/src/testing` holds every primitive to this: a crash, a
clean shutdown, a second worker looking while the first holds the run, and a stale execution. `packages/sixb/tests/run-recovery.e2e.ts`
kills real workers at each commit boundary, and `run-recovery-infra.e2e.ts` does it on PostgreSQL
and a DuckLake PostgreSQL catalog, with a real lease running out.

## Jobs

Work that belongs to no run, such as an index to refresh or a file to render, is a row of `jobs`:
one per project, kind and key, with a JSON payload. `JobStorage` claims it as a run is claimed, and
every decision it makes over a locked row is one of `@sixb/core`'s job plans (`storage/jobs/plan.ts`),
so the stores differ only in SQL.

| `put` when the key holds | Without `replace` | With `replace` |
| --- | --- | --- |
| nothing, or a job finished a day ago | inserts it | inserts it |
| a waiting job | no-op | updates it, at attempt 0 |
| a running job | no-op | stores it as the job's `replacement` |
| a job finished within a day | no-op | waits again, at attempt 0 |

`replace: "failed"` replaces only a job that failed for good. Ingest flushes and vector indexing ask
that way: their work stays in storage until it is done and is asked for on a rhythm, so a job whose
workers were all lost starts over at the next ask, not a day later.

A key keeps one job, the latest asked for: a replacement waits in the job's place once its claim
lets go, however it does (`complete`, `retry`, `handBack`, or a lease that lapses). A handler that
wants to run again later puts its own job with `replace` and a delay, and returns.

| | Value |
| --- | --- |
| Lease | `RUN_LEASE_MS`, 60 s, on the store's clock, renewed by `keepLease` |
| A failed attempt (`retry`) | waits 1 s, doubling, at most 60 s, or the `delayMs` it names; the fifth fails the job, with its error |
| A lapsed lease | the next claim takes the job, one attempt further; past the fifth it comes back `givenUp`, and its worker fails it, after the kind's `giveUp` keeps why |
| A stop (`handBack`) | ready at once, its attempt given back |
| A finished job | kept 24 h (`JOB_RETENTION_MS`), so a repeat put is a no-op; then purged |

The claim reads one candidate at a time: PostgreSQL locks it with `FOR UPDATE SKIP LOCKED`, so
concurrent claims take different jobs, and SQLite holds its write lock from the first read
(`BEGIN IMMEDIATE`). Every write after the claim names its token and answers `false` once the token
no longer holds the job; nothing is fenced beyond that, so a handler's effects must bear running
twice.

`JobWorker` is a `ClaimWorker` that runs a handler per kind. A handler that returns completes the job; one
that throws retries it, after its own delay when it throws `RetryLater`; a stop hands it back; a
lost lease lets go of nothing. A job it could not complete is left to its lease, and runs again.
The orchestrator's maintenance loop purges finished jobs once an hour (`jobsPass`).

Every kind the framework puts, with its payload, is in `job-kinds.ts`; `putJob` and `jobHandlers`
type both ends by it. A job that must never fail, because its intent lives elsewhere in storage,
puts itself again with `replace` (`putJobAgain`), which starts its attempts over: one whose wait
should grow counts its failures in its payload.

| Kind | Key | Claimed by | Asked for again by |
| --- | --- | --- | --- |
| `dataset.ingest.flush` | `<dataset>:<request>` | lake worker | the next `ingest`, and the orchestrator's `ingest` pass |
| `lake.retention` | the interval's start | lake worker | the next interval |
| `vector.index` | the batch, or the work item | orchestrator | the ontology pass |
| `agent.thread.index` | the thread | orchestrator | the agent worker's turn-indexing repair |
| `agent.model-call.check` | the call | orchestrator | each look while pending; upgrading seeds pending generations |
| `artifact.*` | see the [render worker](../../../render-worker/README.md) | render worker | the artifact's next write or read, or the asker's next look |

`runJobStorageContractSuite` in `packages/core/src/testing` holds the three stores to this.
