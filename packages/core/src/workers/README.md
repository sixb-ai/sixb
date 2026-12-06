# Workers

`Worker` supervises a loop, `QueueWorker` claims and settles queue jobs, and `RunWorker` adds what a
durable run needs on top: surviving the process that runs it. `RunClaimWorker` does the same with no
queue: it claims runs straight from their table. This file describes how runs survive.

## Run recovery

A queue delivers jobs at least once, and a run has to come out the same however many deliveries it
takes. So a job is only a reason to look at a run, and the run decides what happens. Every delivery
starts with one claim, in the transaction that holds the run (`planRunClaim`):

| Run | Claim | Delivery |
| --- | --- | --- |
| `queued` | `started` | Starts it, under a new execution token |
| `running`, nothing holds it | `resumed` | Takes it up under a new token, one attempt further |
| `running`, held | `held` | Is a duplicate: comes back when the hold ends |
| `queued`, and a sibling must end first | `waiting` | Waits for the sibling's end to wake the run |
| anything else | `settled` | Has nothing to do: completes |

Three things make that safe:

- **The token.** Every write to a run or its steps carries the token of the execution making it, and
  the store refuses a stale one. A worker that was only slow cannot write over the one that took its
  run.
- **The lease.** A run's `execution` copies the queue lease of the delivery holding it, renewed with
  it (`projectRunLease`). The queue stays the only source of timing. Sync, pipeline and projection
  runs have no queue, and their lease is their own (see "Claiming from the run table"). A duplicate
  can tell a live holder from a dead one, so a second job never fences out a healthy run.
- **The hand-back.** A worker that stops, or an attempt that fails, expires its lease
  (`releaseExecution`), so the job that comes back does not wait one out that nobody holds. If that
  write is lost, the lease runs out by itself. A worker stopped by a deploy hands the attempt back
  too; an attempt that failed stays spent.

A run that loses its worker stays `running`. `cancelled` is not what a stopped worker writes: an
abort signal means the delivery ended, and says nothing about the run. A cancel is a decision
recorded on the run, by anyone and without a token, and the execution holding it finds out at its
next fenced write.

Attempts are counted on the run, never from how often its job came round, so waiting spends nothing.
The delivery past the fifth attempt still gets the run: it records what already happened, a commit
that landed above all, starts nothing new, and ends the run `failed` with the steps or nodes it left
running. It announces its `*.run.finished` like any other: schedules and the Console read that outcome.

### Claiming from the run table

Sync, pipeline and projection workers, and the agent worker for its workflow agent nodes, have no
queue. Each asks its store for the next run (`claimNext`), which takes the oldest ready run of the
project in one transaction: queued, or running
with a lapsed lease, and not held back by a hand-back's delay (`available_at`). Taking it is the same
`planRunClaim` as above, so a run taken twice is impossible rather than a duplicate to detect.

| | Where | Value |
| --- | --- | --- |
| Lease | the run row, on the store's clock | `RUN_LEASE_MS`, 60 s |
| Renewal | `renew`, from the worker | every 20 s |
| Giving up | the worker's own clock, from before the request that set the lease | 10 s before it ends |
| Hand-back after a failure | `available_at`, attempt stays spent | 1 s, doubling to 60 s (a projection's to 5 min, jittered) |
| Hand-back after a stop | lease ends now, attempt given back | none |

`keepLease` is the renewal and the giving up, shared by `RunClaimWorker` and the agent worker. A
renewal that finds another token on the run means the run was lost: the execution aborts and hands
nothing back. A worker with nothing to take looks again a second later, or as soon as a run it held
ends, since that may leave the next run of the same sync ready. Runs of one pipeline or projection
have no such rule: a pipeline's run side by side, each step committing against the version it read,
and a projection's each replace against their own dataset version.

### What each primitive supplies

`RunWorker` is the mechanism for workflows, and `RunClaimWorker` for syncs, pipelines and
projections: claim, lease, hand-back, attempts.

| Primitive | Worker | Resume point | Lives in |
| --- | --- | --- | --- |
| Sync | `RunClaimWorker` | Its one commit: recorded if it landed, otherwise read again from the last checkpoint | `packages/sync-worker/src/run-sync-job.ts` |
| Pipeline | `RunClaimWorker` | The steps not on record as succeeded, found by step id | `packages/pipeline-worker/src/run-pipeline-job.ts`, `run-step.ts` |
| Workflow | `RunWorker` | The first node not on record as finished | `recoverRunning`, `packages/workflow-worker` |
| Projection | `RunClaimWorker` | Adopts its candidate; telemetry from its checkpoint | `packages/projection-worker` |
| Agent turn | `AgentWorker` | None: ends `cancelled` with `finishReason: "interrupted"`, since a replay would repeat tools and bill the turn again | `endLapsedAgentRuns` |
| Workflow agent node | `AgentWorker` | Replayed from its prompt | `packages/agent-worker/src/workflow-node-execution.ts` |
| Webhook | None | Runs the handler again on the provider's retry, once its own lease lapsed | `canRetryWebhookRun`, `packages/core/src/webhooks/delivery-lease.ts` |
| Action | None | None: runs inline, and writes its record once, when it ends | |

What stays specific, and why:

- **Workflows** wake from `waiting` through `resume`, not through a claim: a resume job first checks
  what woke the run (`claimRun`), and a run's `attempt` starts over at each resume, so a workflow
  with ten human steps is not ten attempts in. A run parks in one transaction its token fences
  (`park`), and whatever makes it due records `wake_at` in its own transaction before asking for
  the resume under the run's one resume job id, with `replace`; a wake that moves nothing asks for
  nothing. A wake that lands while the run still runs is kept for its park on that node. The park
  locks the node, then the run, before it writes what the wait needs, so nothing ending the wait
  meanwhile is missed. The job is only a reason to look, and a delivery that cannot resume the
  run now completes instead of going back through the queue's retry, so a resume's tries count
  only resumes that ran: one for a run nothing has woken settles, one that comes early leaves a
  fresh job at `wake_at`, and one for a wait a newer version recorded leaves the run to the `runs`
  pass. That pass asks again for a run still waiting 30 s past its wake time, without disturbing
  a job still waiting or running (`replace: "settled"`), and ends one due for a week. Of two
  deliveries of one wake, `resume` lets one take the run; the other finds it held, or moved on,
  and leaves it. A resume that cannot succeed ends the run `failed`, naming the node, but only
  while the run still waits on that node. Everything that ends a wait, the resume included, takes
  its locks in one order: the agent step's row, the node, then the run.
- **Projections** fence every materializer commit with the token their claim made. A run that fails
  transiently retries without a cap, because each attempt keeps its candidate and its progress. A run
  whose projection changed since it was queued fails on its claim, with the identity it no longer
  matches; the projections pass admits a run for the current revision from the lake.
- **Agents** claim queued conversation turns with `claimNextAgentRun`, which starts the oldest one
  the cloud runs through the run session, under a lease on the run's own clock. A running turn is
  never claimed again: the agent worker's repair pass ends a lost one, children and held approvals
  with it, once its lease lapsed. Turns and workflow agent nodes share the worker's slots, and its
  claims alternate between the two tables. A queued turn's activity on the broker wakes an idle
  worker, so a conversation does not wait for the poll.
- **Webhooks** have no queue, so the API process renews a lease of its own while the handler runs:
  60 s, every 15 s, the numbers of a dataset flush. It survives three lost renewals, so a database
  blip does not run a live handler twice, and it ends well before most providers retry. A retry
  during the lease gets `503` with `Retry-After`, never `202`: the handler may still fail, and a
  provider stops retrying once it hears "accepted". A provider that never retries loses a delivery
  the process died on, as it always did. A run an older API started has no lease and is judged from
  when it started.

### A lake commit and its record

A commit and the record of it are not one transaction. A run writes its rows into a session no reader
sees, so before the commit there is nothing to undo, and after it the version exists whatever happens
to the run. Whoever takes over asks the lake: `findProducedVersion` looks up the version by
`producer.runId` (and `stepId`), the way an ingest flush finds its batch.

The version must still be there. Retention keeps every version back to the earliest commit a live
run or a flush in flight may have left unrecorded (`LakeRetention.keepVersionsForMs`), or a resumed run
would miss its own commit, and write it twice.

A commit can also land and answer with an error: a connection lost during `COMMIT`, or a query after
it. So any error once a run has reached its commit goes through the same lookup before anything calls
the run failed, and if the lake cannot say, the run stays open for the next delivery to ask.

- A **sync** first stores what the commit will have read (`prepareCommit`). Otherwise a crash right
  after the commit would keep the rows and lose the checkpoint they advance, and the next run would
  read them again. Being a fenced write, this is also what stops a stale execution from committing.
  A sync that never prepared a commit has none to look for, however busy its dataset is.
- A plain write then commits against the version it read just before that (`guardLatestVersion`), and
  an execution that slept past its fence is refused. A merge already commits against its base, or
  rebases on source sequences. This guard, and not one run per sync, is what stops a stale process:
  a rule about runs says nothing about a process that already passed it, or about a run an older
  version left. A resumed run looks for its commit once more after taking the guard, so a commit it
  misses lands after the guard. If another writer wins that race, nothing was written, and the run
  goes round again.
- A **pipeline step** does the same with the guard it always had. A step that loses it to the commit
  it was redoing records that commit instead of failing. Steps are found on record by step id, so a
  deploy that moves a step does not run it again; a step the deploy removed ends `cancelled`.

### One run of a sync at a time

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

The worker whose run ended claims again at once, and any other worker finds the next run on its next
look. A sibling whose lease lapsed holds nothing back: the next claim resumes it first, being older.
Only a sibling with an execution counts: an older version's run never promised this rule, so it holds
nothing back, as on that version.

### Runs of a workflow per concurrency key

`.concurrency({ key, limit, join })` is the same rule, per workflow and key, with a limit, and
decided the same way, in the claim:

- **Stored at request.** The key is computed once from the input and stored (`concurrency_key`); a
  workflow-wide limit stores `""`, no limit stores nothing. The claim reads the limit from the
  worker's definitions, so a deploy that changes it applies to runs not started yet.
- **Claimed under the key's lock.** A queued run with a key starts only while fewer than `limit`
  runs of its key are `running` or `waiting`, or `queued` before it (oldest requested first, then by
  id). Otherwise the claim says `waiting` and the run keeps its job, retried with the backoff above.
  Counting the older queued ones is what keeps two runs claimed at once from both starting, and a
  younger run's recheck from overtaking an older one; the advisory lock on `(project, workflow,
  key)` serializes claims of one key with requests joining it.
- **Woken by the run that ends.** Every place a run ends (the worker's observer, the agent worker,
  cancel routes, the `runs` pass, a failed publication) calls `wakeNextWorkflowRun`, after its
  commit: the oldest queued run of the key gets its job again under its own id with `replace`, so
  a job waiting out its backoff is delivered now and a lost one is asked for again. Under a limit
  above 1, a run that starts wakes the next one as well, since two runs ending together wake the
  same one. A wake too many costs one claim that says `waiting`; a lost wake costs a backoff.
- **Joined at request.** With `join`, the request's transaction calls `oldestQueued`, which takes the
  same lock first: a request that finds nothing queues the run the next request joins, and no claim
  starts that run in between. Such a request runs at READ COMMITTED, asked for explicitly: the lock
  is the arbiter, and each read after it must see what the request before committed, where a
  snapshot (a server defaulting to REPEATABLE READ) would hide it and a serializable predicate
  read would conflict with the requests of other keys. It publishes `joinJobId`, as a joining
  sync trigger does. It joins only a run no other run started: a parent's cancel takes its queued
  children, and a change that joined one would go with them.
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

The jobs a workflow run was published under may be settled already: its own, or a join's. The queue
ignores a new job under a settled id, so the `runs` pass brings a queued run back under one that
names that queuing (`queuedJobId`).

### Runs of an older version

A running run with no lease was started by a version that recorded none. A worker of that version may
still hold it during a rolling deploy, and nothing can tell. For `ORPHANED_RUN_AFTER_MS` (24 h from
its start) such a run counts as held: new workers leave it alone, and its old worker finishes it
without a token. After that a delivery finds it settled, and only `republishLostRuns` ends it:
`cancelled`, with an error saying the worker was lost, so the trigger rule fires again.

Rows an older version left can be months old, since nothing swept them. Any run lost for a week ends
the same way instead of going on, so a queued workflow does not fire its side effects by surprise.
`sixb check` counts both what will go on and what will end before the orchestrator starts. A lost job
cannot be told from a stopped queue, so a week is past any outage we mean to survive, and a queue
stopped for longer has its runs end. A job still in such a queue can reach its run first.

### Jobs that never come back

A delivery can only recover a run it reaches. `republishLostRuns` is the orchestrator's `runs` pass,
every 30 seconds on its maintenance loop. It brings a job to workflows that have none: queued runs
whose job was lost, and running runs whose lease lapsed, which covers one handed back. A job on its
way gets 30 seconds first, so a clean shutdown publishes
nothing beside the job that came back. It is the only way back for them, so a deployment with no
orchestrator leaves a lost one where it is. Sync, pipeline and projection runs need no job: the next
claim takes them, and the pass only ends the sync and pipeline runs that are stale or orphaned.

It asks each store for those runs alone (`listLost`), from the `(project_id, status, ...)` index:
queued and running rows are few however long the history, so a project with nothing lost reads no
row, and live runs cannot use up its limit. Running runs come first, because queued ones may only be
waiting for a sibling. Being wrong about a job being lost costs a delivery that
finds the run held or finished.

### Limits

- Two executions asleep at once: if an attempt's commit lands after a later attempt prepared its own,
  the run records the later attempt's checkpoint with the earlier attempt's rows. It takes two
  processes paused for longer than a lease, each at its last moment.
- An old worker running for longer than `ORPHANED_RUN_AFTER_MS` after its version was replaced has its
  run cancelled under it.
- Events are not transactional with anything here: a step that finished before a crash does not
  announce its version again.
- A commit that fails its reply while still landing, and becomes visible only after the lookup, reads
  as not landed. The lake answers `COMMIT` once it is durable, so this takes a lake that replies
  before its own commit is readable.

`runRunRecoveryContractSuite` in `packages/core/src/testing` holds every primitive to this: a crash, a
clean shutdown, a duplicate delivery, and a stale execution. `packages/cli/tests/run-recovery.e2e.ts`
kills real workers at each commit boundary, and `run-recovery-infra.e2e.ts` does it on BullMQ,
PostgreSQL and a DuckLake PostgreSQL catalog, with a real lease running out.
