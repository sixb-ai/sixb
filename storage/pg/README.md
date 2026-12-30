# @sixb/pg

PostgreSQL storage provider for Sixb.

One shared connection pool (porsager `postgres`) backs every Sixb store: objects, ontology commits,
auth, agents, the immutable execution and AI usage ledgers, timeseries, and the run history for
actions, syncs, pipelines, projections, workflows, webhooks, and managed connector connections.
This is the provider to use for anything you intend to operate.

Needs PostgreSQL 14 or later: `migrate()` refuses an older server before it changes anything.

## Install

```bash
bun add @sixb/pg
```

## Usage

```ts
import { PostgresStorage } from "@sixb/pg"
import { createSixb } from "@sixb/core"

const storage = new PostgresStorage({
  connectionString: process.env.DATABASE_URL,
})

export const sixb = createSixb({ storage })
```

When the project runs as several processes, give it a broker too, in the same database, so agent
replies show as they are written ([Broker](#broker)):

```ts
import { PostgresBroker, PostgresStorage } from "@sixb/pg"

export const sixb = createSixb({ storage, broker: new PostgresBroker(storage) })
```

All Sixb tables live in one schema, `sixb` by default. Set `schemaName` to share a database with
other applications; it is pinned through `search_path` on every pooled connection.

## Migrations

`PostgresStorage` exposes core's `StorageMigrator` contract. The CLI runs it at startup and
`sixb db migrate` runs it on demand — you do not write migrations, they ship inside this package.

Applied migrations are checksummed. Schema changes ship as new ordered steps; changing an already
applied step fails startup instead of silently rewriting migration history. Before 1.0, an explicitly
breaking migration may still require recreating the database. `dropSchema()` exists for exactly
that, and for test teardown — it deletes every Sixb table and the schema itself.

## Vector profiles

Named `search.vectors` profiles persist by default after the standard migrations. Embeddings
and provenance live in `object_vectors`, using native `real[]` values; pgvector is not required.

```ts
await sixb.objects(Product).byId("product-1").vector("content").index()
```

Generation runs outside the transaction. The subsequent write checks object and vector revisions;
source changes invalidate affected profiles atomically, including projection updates. Reindexing
leaves the business object's version and events unchanged.

Search requires pgvector installed in the `public` schema by the database administrator:

```sql
CREATE EXTENSION vector WITH SCHEMA public;
```

```ts
const result = await sixb.objects(Product).query()
  .vector("content", "lightweight running shoes", { k: 10 }).list()
```

Sixb normalizes stored and query vectors to unit length. Filters, read scopes and
source-property permissions apply before ranking, whichever way a search ranks:

| Eligible vectors | Search |
| --- | --- |
| Up to 10,000 (16 million coordinates) | Exact cosine over each one |
| More | The profile's HNSW index, approximate: pgvector reads nearest vectors until `k` of them pass the filters |

Query preparation (`sixb db migrate`) builds one index per profile and embedding model, partial on
those, over `halfvec` casts of the stored values. Building runs concurrently, past
`statementTimeoutMillis`, and takes about a minute per 100,000 vectors at 1,536 dimensions; the
index holds about 4 KB per vector. A profile whose model changes gets a new index and its old one
is dropped. A build that fails is a preparation warning, not a failure. Preparation runs again
while an index it builds is missing or invalid: after a failed or interrupted build, a dropped
index, or pgvector installed or updated since. A search past the exact limit fails with
`vector_index_missing` until its index is built. Profiles over 4,000 dimensions get no index and
keep the exact limit.

Approximate search finds about nine in ten of the true nearest, and can return fewer than `k`
when a filter keeps only a small share of a large profile. Configure `statementTimeoutMillis` to
bound SQL execution time.

Projections refresh embeddings in the background. Use `index()` to index existing objects after
adding or changing a profile, or to retry explicitly.

The index search needs pgvector 0.8.0 or later, whose index scans keep reading until enough
vectors pass a filter. With an older one, preparation says so and searches stay exact, up to the
limit. Tested with pgvector 0.8.1.

## Pooling and timeouts

| Option | Default | Why you would set it |
| --- | --- | --- |
| `maxConcurrentAggregates` | `1` | Counts, facets and summaries at once, out of the [work that may last](#work-that-may-last). Increase for larger database CPUs after measuring. |
| `max` | from the budget | Pool size: what the [connection budget](#connection-budget) leaves, 10 outside `sixb serve`. Each process gets its own pool. It connects outside it too: 1 more for lease renewals, and 1 that listens for queued work and live text. |
| `statementTimeoutMillis` | unset | A single stalled query can otherwise pin its connection until the process restarts. Keep it generous or unset for workers that run long bulk writes. |
| `idleInTransactionSessionTimeoutMillis` | unset | Aborts transactions left open and idle, releasing the connection. |
| `idleTimeoutMillis` | `60000` | Returns idle connections to the server. Longer keeps quiet apps warm, but holds slots: the pools of every role and replica must fit `max_connections`. |
| `connectTimeoutMillis` | `10000` | Fail fast when the database is unreachable. |
| `shutdownTimeoutMillis` | `5000` | `close()` stops accepting queries and waits this long for in-flight work, so a restart drains instead of severing live writes. |

Call `close()` on shutdown.

### Connection budget

A process stays within a number of connections to its database, its budget, which the storage and
the lake divide between them: `readConnectionBudget` in `@sixb/core/internal/machine`. The budget is
6 on a branch, else `SIXB_DB_CONNECTIONS`, else the role `sixb serve` sets in `SIXB_ROLE` before it
loads the project (web 8, orchestrator 6, agents 6, worker 12), else 20.

```txt
budget = 1 listener + 1 lease connection + 2 x lake operations + pool
           (storage, outside the pool)        (lake catalog)
```

The lake gets one operation for every 4 connections past the 2, from 1 to 4, so its catalog never
holds more than the pool: 6 gives a pool of 2, 8 a pool of 4, 12 a pool of 6, 20 a pool of 10. Each
provider reads the budget as it is constructed and keeps to its own part, so neither needs the
other, and a process with no lake leaves the lake's part unused.

An explicit `max` wins over a role's budget. Against `SIXB_DB_CONNECTIONS` it must fit the pool's
part, or the constructor throws and names the budget that would: a number the operator stated is
one the database was sized for.

A process on a branch (`SIXB_BRANCH`) gets a branch's budget, 6, whatever its role: it runs on
production's database. The project's own storage there only opens the branch (`createSixb`), with the
branch's login, and connects to nothing itself.

What the budget leaves out: a branch copy's lanes, each a connection as production's login and one
as the branch's own. `copyLanesFor` sizes them from the pool, so that the two copies a process
runs at once by default open no more than it holds: 1 lane on a worker, 4 from a pool of 16. The first lane's
login connection also holds the lock that keeps the branch to one creation, so a copy takes nothing
from the pool for as long as it lasts. The lake's copy holds up to 2 catalog connections beside them.

### Work that may last

A pool of a few connections answers short work whatever else runs, because the rest never takes the
last connection (`src/admission.ts`). Each operation says what it is:

| Work | What it is | At once |
| --- | --- | --- |
| `short` | Reads of objects by id, claims, admissions of runs, what a turn reads and writes of its conversation, one-statement writes, `ping` | the whole pool |
| `write` | Transactions that write: they wait for others' locks | `max - 2` |
| `scan` | Searches, lists, the Console's run lists and logs, histories: they read what their filters pass over | `max - 2` |
| `aggregate` | Counts, facets, and the usage and activity summaries | `maxConcurrentAggregates` of the scans |

Writes and scans share `max - 1` places, so neither takes them all: on a web server's pool of 4, an
edit starts beside two slow searches, and a list beside two edits that wait for a row. Each number
is one at least, so a pool of 2 runs one of either at a time.

Work that may last waits for its place in arrival order among its kind, then holds a connection of
its own, so no short query is pipelined behind it. The wait counts in the 30 seconds an operation
gives a connection, past which it fails with `storage.unavailable` and says what holds the places.

- **A transaction is a `write` unless it says otherwise** (`runPgTransaction`'s `work`), and a read
  that may scan goes through `runPgRead`.
- **A `short` transaction waits 5 seconds at most for a lock**: PostgreSQL ends it
  (`lock_timeout`), and it fails with `storage.unavailable`, having written nothing. A claim skips
  locked rows, an admission meets another one's few statements, a read through a share only needs
  one snapshot. Core asks for one with `storage.transaction(run, { short: true })`.
- **What a turn does by itself is `short`**: its claim, its inbox, its model calls' accounting and
  its end (`runConversationTransaction`). `sixb serve agents` has a pool of 2 for every turn, so one
  tool's search or edit may last without holding up the other turns. Those of several tools take
  turns.
- **A query that names its objects is `short`**: its filters only see those objects (`pgQueryWork`).
- **Nothing waits for a place while it holds one**, or two operations could wait for each other for
  good. An operation gives a place back before it takes another, as a page then its total do, and
  what it calls meanwhile receives its connection, never the pool. What must outlast that, such as
  a branch copy, connects outside it.
- Lease renewals and a branch copy's lanes have pools of their own, which use all their connections.

### Behind a connection pooler

Every connection of a storage, the pool's, the listener's and the lease connection, starts with the
same parameters: `search_path`, `enable_incremental_sort` and `jit`, and the timeouts its options
set. A pooler refuses those it is not told to ignore, and ignoring one drops it: the database user
must carry it instead (`docs/deployment/overview.md`, "Behind PgBouncer"). A setting that only some
work needs is set in that work's transaction, never at startup, as `renewPgLease` does.

A branch's connections also start with their lock scope and connect as a login of their own, which
a pooler bound to one user refuses.

`prepare` defaults to `true`, which is correct for a direct connection. In PgBouncer transaction
mode, server-side prepared statements need PgBouncer >= 1.21 with `max_prepared_statements > 0`; set
`prepare: false` for an older PgBouncer, or when that setting is `0`.

A pooler in transaction mode delivers no notifications (`LISTEN`), so workers are not woken when work
is queued: they look for it every second, and log a warning once. `PostgresBroker` looks for live
text four times a second, so it shows in small bursts. Connect to PostgreSQL directly, or through a
session-mode pool, for both to be immediate.

## Transactions

```ts
await storage.transaction(
  async (tx) => {
    // Use `tx`, never the root storage — the root throws inside a transaction callback.
  },
  { isolation: "serializable" }
)
```

A transaction runs at READ COMMITTED unless it asks for another level: the provider names the level
on every transaction it opens, so the server's `default_transaction_isolation` changes nothing. The
operations that decide under a row lock, such as claiming a workflow run or ending a child run,
need READ COMMITTED, and refuse to run inside a `repeatableRead` or `serializable` transaction:
call them outside it. Reads through `tx.objects` need one snapshot, and ask for `serializable`.

Nested transactions are rejected. A serialization conflict or deadlock surfaces as a
`StorageTransactionError` with `code: "serialization_failure"`, which is the signal that the
operation is safe to retry.

### Run fences

Every transaction of a projection run that writes the ontology first locks the run's row and checks
its execution token. The chunks of an object or link projection lock it `FOR KEY SHARE`, not
`FOR UPDATE`: under `FOR UPDATE`, the run's own lease renewal would wait for the commit, and its
chunks, which commit side by side, for each other.

Migration `147-run-claim-keys` adds a plain unique index on
`(project_id, id, execution_token)`, which makes the token a key column. PostgreSQL then sorts the
writes to a run's row:

| Write | Row lock | While a commit holds the fence |
|---|---|---|
| Lease renewal, hand-back, interrupt, progress (token unchanged) | `FOR NO KEY UPDATE` | goes on |
| Claim, reclaim after the lease lapsed (new token) | `FOR UPDATE … SKIP LOCKED` | passes the run by |
| Finish: succeeded, failed, cancelled, superseded (token cleared) | `FOR UPDATE` | waits |
| Delete | `FOR UPDATE` | waits |

Every change of owner changes the token, and every status change that ends a run clears it, so
no other execution writes for the run until the fenced commit ends. A hand-back changes neither:
the claim that follows does, and waits. The claim and finish paths lock `FOR UPDATE` themselves;
the index makes any token update wait, whichever statement issues it.

A person's cancel is such a finish. A run keeps several chunks in flight, so one of them always
holds the row: a cancel that only waited would wait for the whole run. `interrupt` first ends the
run's lease, which changes no key and so waits for none of them, and a chunk that finds the lease
over is refused. The cancel then waits for the chunks already open, and no others.

A transaction that also updates the run, as a telemetry batch advancing its checkpoint or a finish
ending it, asks for `updatesRun` and locks `FOR UPDATE` from the start. `FOR KEY SHARE` would let it
in beside a commit of the run still landing. A finish would not see that commit, and end as `failed`
a run that applied its version; and two transactions that share the row and then update it wait for
each other, a deadlock. Both are short. Sync, pipeline and workflow runs lock their rows only in
short transactions that read and write the run itself, with no commit under them, and keep
`FOR UPDATE`.

Renewals run one after the other on one connection of their own, outside the pool, and each waits
at most a second for its run's row (`lock_timeout`): one that waits never holds up the others for
longer. It is tried again at the next renewal, 20 s later, which still lands 10 s before the worker
would let the lease go.

### Work wake-ups

Workers do not wait for their next look: the write that makes work ready notifies them. Migration
`148-work-wakeups` adds triggers that call `pg_notify('sixb_work', …)` with the schema and a topic
(`sync`, `workflow`, `job:<kind>`…), so every process hears of it once that write commits, whichever
code made it.

- **One listener per process.** `PgNotifications` opens one `LISTEN` connection, outside the pool,
  from the first that listens to the last: workers, and the [broker](#broker)'s subscriptions. The
  driver reopens it when it drops, and each then looks once, for what was notified meanwhile.
- **Hearing is proven.** `LISTEN` succeeds behind a pooler that will never deliver anything. The
  listener sends itself a notification through the pool, and counts as hearing once it comes back.
  Until then workers look every second; after 10 s it says so, and keeps trying.
- **Time notifies nobody.** A lease that ends or a delay that passes writes nothing, so an idle
  worker asks when the next one is due (`nextReadyMs`), on the database's clock, and looks then.
- **A run that falls asleep notifies only when it wakes soon.** It frees nothing, and an idle worker
  looks again within 5 s, so only a `wake_at` due within 10 s notifies. Otherwise every run that
  sleeps would wake every worker into a look that finds nothing.
- **Notifying is the end of a transaction.** PostgreSQL takes one lock for the whole server when a
  transaction that notified commits, and holds it to the end of that commit, so those commits follow
  one another: one commit per flush of the disk. Queueing a run can pay that; every commit that logs
  events could not. So no trigger announces events: the process that committed them does, after
  (`PgNotifications.announce`), at most every few milliseconds, in a statement that does not wait for
  the disk.
  If the process dies in between, readers find the events at their next look.

A table whose rows workers claim needs its triggers here, its topic in `WorkTopic`, its writes in
`announceReadyWork`, and when its held or delayed rows are ready in `READY_AT`.

### Event log

`storage.events` holds what happened in each project, in one order every reader sees, and each event
is written in the transaction that caused it. Transactions run at once and end in any order, so an
event's place cannot be given when it is written: a reader past a larger place would never see a
smaller one that commits later.

- **Batches.** An append writes its events as a batch, with their rank in it. The batch's last event
  carries the batch's size, which fires `event_log_committed`, a deferred constraint trigger.
- **A commit draws a ticket.** The trigger adds the batch's row to `event_log_placements` with a
  number drawn from a sequence, one per transaction. It runs inside COMMIT, under no lock, so commits
  never wait for each other. If B wrote an object after A committed, or waited for a lock of A's, A
  drew the smaller one. Draw it nowhere else: a transaction that logged, then waited for another one,
  would come before it. The sequence must keep no cache.
- **Readers give the positions.** `read`, `end`, `append`, `trim`, `readers.open` and `readers.lag`
  first call `place_event_batches`: under the project's advisory lock, it numbers what committed
  since the last call, in the order of tickets. Whoever sees a commit sees those it followed, so they
  are numbered before it. A commit seen late is numbered late, past every position already read. With
  nothing to number, it reads one index and takes no lock.
- **In small transactions.** The procedure commits every ten thousand batches, so a backlog is never
  one long transaction, and a reader that dies leaves the rest to the next. Each transaction takes
  the lock in one statement and numbers in the next, which then sees what the last holder wrote.
- **A key is a batch of its own.** An event with an idempotency key may already be there. Alone in
  its batch, it leaves nothing behind when it is skipped.
- **Cursors** are `e1.<position>.<rank>`. They name nothing of the server, so a dump restored
  elsewhere keeps reading.
- **A read is one statement**, so what it calls the end is what its events were read against. It
  walks placements until they hold a page, then reads those batches alone.
- **Named readers** keep the place of each of their lanes in `event_log_readers`. One statement moves
  them all, and locks them by name first: two orchestrators that move the same lanes wait for each
  other, and never deadlock.
- **Trims** delete whole batches, oldest first, and record the last one in `event_log_trims`: a
  cursor before it has expired. A batch counts as read, for the size limit, once every lane of every
  reader is past its last event.
- **Numbered rows stay in the index on rows to number until a vacuum.** A transaction left open for
  hours in this database, such as a dump, keeps them there, and every read walks past them: about
  8 ms per read for each 100,000 commits since it opened. After an hour at 100 commits a second,
  that is 30 ms a read. Commits are not slowed.

### Run logs

`storage.logs` holds what runs logged, outside any transaction of theirs. An append is one statement:
it takes the project's log lock, then inserts its lines, so a position is given only once every smaller
one is committed. A trim weighs lines by the primary key alone, then deletes them in batches, and
`log_trims` keeps the last one gone.

### Broker

`PostgresBroker` (`src/broker/`) is core's `Broker` in two tables of the storage's schema. It carries
what is only worth seeing live, such as an agent's reply as it is written: what a run needs is in the
storage's own tables. It takes a `PostgresStorage` for its connections, and opens none itself: on a
branch, `createSixb` moves it to the branch's storage (`withStorage`).

- **Connections.** Appends and reads take one from the storage's pool for a statement each. A process
  that follows streams holds the listener it shares with [work wake-ups](#work-wake-ups), however many
  streams it follows.
- **The tables are `UNLOGGED`.** Live text costs no WAL, and is not on a replica. A crash of PostgreSQL
  empties them, with what no reader had taken yet; a clean restart does not.
- **A stream's row is its lock**, held to the end of an append, so a reader never sees a position
  before a smaller one. Appends that do not wait for each other are stored in the order they arrive.
- **Cursors** are `b1.<stream>.<position>`. A stream that was deleted or lost to a crash comes back
  with another random number, and its old cursors have expired.
- **An append announces its stream once it is committed**, never in its transaction, for the reason
  events are ([Work wake-ups](#work-wake-ups)). A subscription reads when it hears of it. One query
  also looks at every followed stream, each 5 s, or each 250 ms while no notification is heard, so a
  process that dies before it announces delays its records and loses none.
- **Retention is applied as a stream is read** (`broker_floor`), and its old records are deleted every
  64 appended. A process that appends deletes the streams whose records are all too old, at most every
  10 minutes, in the background.
- **An append waits for a database that went away**, as through a restart, and is sent again for up to
  5 s; a host that does not answer takes one `connectTimeoutMillis`. The wait is shared: a longer outage
  holds up a reply once, not at every record. Every record has an idempotency key, the broker's own
  when the caller gives none, so one whose answer was lost with its connection is stored once.

## Concurrent commits

Every ontology commit (an edit, a telemetry append, a chunk of a projection) runs at READ COMMITTED
and locks what it rests on before it reads it, so what it read stays as read until it commits. The
code is in `src/ontology-storage/locks.ts`; core says what a commit touches (`commit-locks.ts` in its
materializer) and runs again one that was overtaken.

**What is locked, in this order.** Advisory locks go first, in one statement, in the order of the
first four rows below and by name within a row (`ONTOLOGY_LOCK_RANKS` in `src/transactions.ts`).
Types come before absences: the last attempt of a commit, which waits for its types, holds no
absence another commit of those types could come to ask for.

| Lock | Held by | For |
| --- | --- | --- |
| the commit's id, idempotency key and origin; the source whose record it moves | itself, exclusively | two attempts of one commit: the second waits, then replays |
| a type's objects, a type's links | every commit shared; its last attempt, and the start of a type migration, exclusively | who must not be overtaken |
| a type's absent objects, 16 of them | who creates one of its objects one, exclusively; who relies on an absence all, shared; who may create one both: all, one of them exclusively | an object with no row to lock |
| a unique property's values, 1 of 16 by value | who expects it free exclusively, who gives it to an object shared, as it writes | a value with no holder to lock |
| the row in `objects` | `KEY SHARE` the target of a link, `SHARE` an expected object, `NO KEY UPDATE` a written one, `UPDATE` a deleted one | everything else, by type then primary id |
| the row in `links` | `KEY SHARE` a link a commit expects | the delete of its target, which locks no source |
| a unique property | commits that change its values shared, its preparation exclusively | taken just before the values are written |

**A link belongs to its source.** An edit of a link locks its source as written and its target as
existing. Whoever holds an object as deleted therefore holds back every edit of its links, and takes
them away without a lock on their other ends. So a commit that expects a link holds its row too: with
its source alone, the link could go with its target before the commit ends.

| Commit | Reads before it locks | Locks | Then |
| --- | --- | --- | --- |
| object patch, vector publish | its execution | identity; its types' objects; the rows | reads each object's state, writes against the revision it read |
| object create, upsert | its execution | the same, an absence lock of its type, and the links of the types it can be linked with | an object that did not exist: reads the links that wait for it, then holds the existence of their other ends; one that appeared since starts it again; two creators meet at the primary key, or at the edits' row of an object an edit keeps absent |
| object restore | its execution | the same, its type's absence locks as one that may create it | an object that did not exist: reads its links, then holds the existence of their other ends |
| object delete | its execution | the same, its row as deleted | reads its links, and leaves their other ends unlocked: its own row keeps the links still |
| link write | its execution | identity; both types' links; source written, target existing | reads the link or its slot under the source's lock |
| with expectations | its execution | the same, expected objects and links' sources as read, then the expected links; objects expected missing and values expected free, by their absence | a stale expectation is a read conflict |
| unique value | its execution | the same; as it writes, the property and the value, both shared | the primary key of `object_unique_values` gives it to one object |
| telemetry append | its execution and run | identity; its types' objects; each object as written | newest reading decided under the object's lock |
| chunk of a projection | its execution and run | identity; its types' objects and links; its roots' objects, as an upsert or a delete locks them, and its links as a link write does | reads their state and the source's roots, writes against the revisions it read |
| links of an object with many, from a projection | its execution and run, and which links the page holds | identity; the links of its types; then each link of the page as a link write does | reads each link under those locks, writes against the revision it read |
| end of a projection run | its execution | the run's row | reads whether the run's commit landed |
| object type migration | its plan, with the app's writes paused | to start, its types, exclusively, after the last commit still landing; then the objects of each batch | an edit that read before finds its revision moved |

**Absences are held by type.** A commit does one of three things with the absence of an object:

- **It ends it**, as a create does. Two creators in different processes wait for each other one time
  in 16, and meet at the primary key when they create the same object.
- **It relies on it**: it found a link's target missing, or expects an object missing. It holds back
  every commit that could create an object of that type until it ends. Commits that only rely on
  absences never wait for each other.
- **It relies on it and may end it**. A restore brings the object back if its source still holds it,
  and nothing otherwise. It holds back both others and its own kind, so the restores of a type run
  one after the other. Without that, two restores of linked objects would each find the other end
  missing, and the link would be lost.

A commit that creates an object it also expects missing, as a get-or-create does, holds it as its
creator: relying on it, two of them that each create what the other expects missing would both commit.

A creator may leave its object absent after all: an edit refuses one operation of a batch, or deletes
what it created; a chunk leaves out an object whose unique value another holds, and still links to it.
It then relies on the absence, for the links it read or wrote. It takes the rest of the type's
absence locks and reads the object again: one created since starts the commit again.

**Losing anyway.** Commits that lock the same objects in crossing orders deadlock, and PostgreSQL ends
one. An insert or a revision check can find that another commit got there first. Core runs such a
commit again. Its last attempt takes every type it names exclusively, objects and links both, so no
commit that could lock one of its objects runs beside it.

**One release at a time.** A process of a release from before these locks takes none of them, and its
SERIALIZABLE transactions see no conflict with READ COMMITTED ones: side by side, one can link an
object the other deletes. Stop every process of such a release before starting this one.
`sixb deploy` does so whenever storage migrations are pending.

**No session locks.** Every lock ends with the transaction, by commit or rollback, so a statement
that fails while it waits for one leaves nothing on the connection that goes back to the pool.

## Statistics

PostgreSQL plans a statement from its tables' statistics, and may cache the plan of a prepared
statement for the connection. A table that grows fast outruns both: autovacuum analyzes it a minute
later at best, and a plan cached while it was empty costs a sequential scan at nothing, so it reads
the whole table for each key.

- **Lookups start from their keys.** The reads a commit makes for the roots of a source and for links
  probe an index from each requested key, in a `LATERAL` with `OFFSET 0` the planner cannot flatten: no join order
  can start from every row of the project, whatever the statistics say. The two indexes of link
  rows, by source and by target, each name their own end in their predicate, as do the two of link
  edits, so a lookup by one end cannot read the other's index and filter every row.
- **The links around an object come in pages.** Each table that names links has an index by source
  and one by target that go on to the other end, so a page starts where the last one stopped and
  reads what it returns (`src/ontology-storage/incident-links.ts`).
- **ANALYZE as tables grow** (`src/ontology-storage/statistics.ts`). Each commit counts the rows it
  changed in each type's partition, `objects` as a whole, `links`, `object_unique_values` and the
  source tables. Once a table's changes since its last refresh reach the rows it then held, and at
  least 1 000, the storage analyzes it after the commit, in the background, on one connection of the
  pool, one table at a time. Doubling keeps that to a few ANALYZE a table over a whole load, and
  never holds a commit's locks. ANALYZE also drops the plans cached on the table, in every session.
  - It leaves a table autovacuum is working on, or analyzed since the last look.
  - It takes a third of the default sample, gives up a lock after 500 ms, before waiting would
    cancel autovacuum, and stops after 30 s; it then leaves the table to autovacuum for ten minutes.
- **Custom plans until then.** The first commit of a projection's run, and any commit that starts
  while a refresh runs, sets `plan_cache_mode = force_custom_plan`.

A process counts its own commits only, so autovacuum still owns routine maintenance.

## Branches

`storage.branches` implements core's `Branches` contract: a branch here is one copy of production's
data at one moment, in production's own database. A git branch has one for each of its runtimes
(`packages/core/src/branches/README.md`), each apart from the others. The code is in `src/branches/`.

**A schema and a login per branch.** Each branch is a schema, `<schema>_branch_<slug>_<hash>` (cut
to PostgreSQL's 63 bytes), owned by a role of its own, `sixb_branch_<hash>`. `create` gives the role
a random password and returns both (`BranchLogin`): whoever opens the branch connects as it, with
the branch's schema as its `search_path`, and needs no login of production's. The login owns its
schema and holds no privilege on production's, so what runs on the branch, the project's own code
included, cannot read or write production's (`42501`). Creating the branch again makes a new
password.

The password goes to the server in the statement that makes the role, as managed servers require
(some refuse a hash). A server that logs its DDL (`log_statement = ddl`) logs it with the
statement: it opens that one copy, until the copy is made again or dropped.

**`CREATEROLE`.** Production's login creates and drops the roles. Without the attribute, `create`
refuses and prints the statement to run as a superuser: `ALTER ROLE "<login>" CREATEROLE`. Opening a
branch needs none of it. On a database that took `CONNECT` from `PUBLIC`, it grants it to each role.

**Advisory locks.** They belong to the whole database. A branch's sessions carry their schema in
`sixb.lock_scope`, and `lockAdvisoryKeys` moves their keys apart by it, so a branch never waits on
production's locks. Production's sessions have no scope: their keys are unchanged.

**What it shares.** Privileges are apart, the instance is not: a branch loads the same server, may
hold up to 40 of its connections (`CONNECTION LIMIT`), and could take one of production's advisory
locks on purpose. Its login can also connect to the server's other databases, as any login may,
until `REVOKE CONNECT ON DATABASE <name> FROM PUBLIC`. A database with a schema every login may create
in, as `public` was before PostgreSQL 15, is refused at `create`: production's queries could run a
function a branch puts there.

**Timeouts.** A branch's sessions run under a 15-minute statement timeout, a 1-minute idle
transaction timeout and, on PostgreSQL 17, a 30-minute transaction timeout, or production's own when
shorter. A branch never holds back production's vacuum for long.

**What a branch holds.** `src/branches/tables.ts` classifies every table. Copied: objects with
their partitions, links, edits, telemetry, vectors, unique values, commits, projection state,
members, and the artifacts objects hold. Left empty: sessions, tokens, invitations, shared links,
connections, conversations, AI accounting, activity, run history, pending work and hosted-branch
records. A test fails when a migration adds a table in neither list. Copied commits name one
execution the copy records; a service account forgets the session it was created in.

The runs of telemetry projections are the exception to run history. Such a projection keeps no
source: only its runs say which rows it applied. They are copied with their executions, which their
commits go on naming, so the branch applies no version twice, and finishes a run still open on its
copy once production's lease on it expires.

So is each sync's last run that succeeded (`PG_BRANCH_SYNC_RUNS`): it holds the checkpoint the next
run reads from. It takes an execution of the copy's, as the one that ran it may name a caller the
branch does not hold. The runs of connected accounts stay behind with their connections.

**How `create` copies.**

1. As the role: this package's migrations on the new schema, the partitions of `objects`
   production has, then the copied tables lose their secondary indexes and foreign keys.
2. As production's login, on its lanes (`copyLanesFor`: 1 on a worker, up to 4 from a pool of 16):
   lane 0 opens a `REPEATABLE READ` transaction, exports its snapshot (`pg_export_snapshot`) and
   lists the tables and partitions to copy inside it; the other lanes adopt the snapshot. Each lane
   runs one `INSERT … SELECT` per unit, largest first, and commits as soon as none is left. A
   partition production adds during the copy is seen on one side of the snapshot or the other, and
   its rows go through the branch's `objects`.
3. Identity sequences continue from production's; indexes are built again, then foreign keys,
   which check every copied row; then `ANALYZE`.
4. The last run of each sync, on its own: the lake is copied right after, and rows a sync adds there
   once its run is copied would be read again. The sync worker refuses to append in that case.

A copy holds 2 connections a lane: one as production's login, one as the branch's. The schema's comment says
`loading` until the copy finished: `list` leaves it out, `open` refuses it, and the next `create`
drops it and starts again. A copy that fails drops the schema and the role. A session advisory lock
keeps two processes from creating the same branch at once.

**Sizes.** `sizes` sums `pg_total_relation_size` over a branch's tables. It takes each table's lock, so
it gives up after 500 ms, and says no size rather than wait for a branch's migration.

**Dropping** closes the storages `open` returned here, then ends the login, so nothing connects
again, and the sessions it still has elsewhere, and drops the schema and the role. Another session
that writes in the schema is ended too. One that only reads it, as `pg_dump` does with every schema
of the database, goes on: the drop fails, and the branch worker tries it again. Dropping again does
nothing.

## Preparing queries

Declare query capabilities on properties and recurring compound access patterns on the object type:

```ts
const User = defineObjectType({
  id: "User",
  name: "User",
  properties: [
    prop("id", "string", { primary: true, required: true }),
    prop("status", "string", { query: { searchable: true, filterable: true, facet: true } }),
    prop("createdAt", "timestamp", { query: { searchable: true, sortable: true } }),
    prop("searchText", "string", { query: { searchable: true, text: true } }),
  ],
  query: {
    indexes: [
      { kind: "sort", fields: [{ propertyId: "createdAt" }], filters: ["status"] },
      { kind: "text", propertyId: "searchText", filters: ["status"] },
    ],
  },
})
```

Sixb prepares declared query structures automatically after schema migrations, before its
CLI development runtime or production services start. `bun sixb db migrate` performs both steps;
`bun sixb db prepare` remains available for explicit preparation. `--no-migrate` and
`SIXB_SKIP_MIGRATION=1` disable both steps for production services when a separate release step
has already run them. No index is built in a request handler.

`objects` is partitioned by object type, so a query plans against its own type's indexes alone,
however many types the ontology has. Preparation gives each type its partition and builds its
indexes and statistics there. A row of a type without a partition waits in `objects_default`, and
moves across at that type's first preparation.

### Upgrading to the partitioned layout

Migration `086-partition-objects` holds `objects` exclusively while it copies the rows, and
preparation then rebuilds every query index. **Stop every service first**: a repeatable-read
transaction already waiting on that lock when it commits reads the new table with an older snapshot,
and sees no rows instead of an error. Services also read without query indexes until preparation
finishes.

```sh
pg_dump --format=custom ...   # There is no down migration.
bun sixb deploy stop
bun sixb deploy               # Migrates and prepares, then starts the services.
```

A deployment from before this layout cannot start against the migrated database, so going back means
restoring the backup. Autovacuum never analyzes a partitioned table itself, only its partitions:
the storage analyzes `objects` as it grows (see "Statistics").

Custom runtimes can opt into the same lifecycle with:

```ts
await migrateStorage(storage, {
  projectId: sixb.id,
  ontology: sixb.definitions.ontology,
  security: sixb.definitions.security,
})
```

`security` lets preparation index the roles' view conditions; without it, the indexes an earlier
preparation built for them stay as they are. A member's ordered page walks a sort index, unless
the statistics on those conditions list none of the member's keys: such a member sees few objects,
which their page reads first through the condition's index, then sorts. Passing only `storage` retains schema-only migration. Providers without query preparation,
including SQLite and in-memory storage, continue normally; explicitly calling
`prepareObjectQueries` or `db prepare` on them reports the unsupported capability.

Each project database has one preparation record, enforced by a singleton key. PostgreSQL records
the completed declaration fingerprint there. Unchanged declarations need one small
read, without index DDL, statistics refreshes, or object-table locks. Concurrent
instances serialize changed preparation and recheck completion before doing work, including with
a single-connection pool. Completion is recorded only after every step succeeds; failures stop
startup and are surfaced. Indexes are additive across rolling releases.
A removed declaration does not remove its physical structures. The completion record assumes
framework-owned structures have not been manually dropped or changed.

**Allow maintenance time for the initial preparation.** To avoid doing it at service startup,
run `bun sixb db migrate` before starting the new release. Ordinary indexes build concurrently. A text
hint also adds STORED generated columns: the initial call rewrites the objects table under an
exclusive lock.
Making a property unique reads every object of its type once, in one transaction. Commits that set or
clear that property wait for it; others do not.
Provide all definitions together, allow temporary disk headroom, and measure projection throughput.
Preparation attempts to install `pg_trgm` in `public`; the database administrator must provide that
extension when the maintenance role cannot install it.

Preparation creates access paths for enabled filter, sort and text operations, incoming links,
and the explicitly declared combinations. Compound sort filters are string equality prefixes;
queries without those filters need an unfiltered index too. Primary identity predicates use the
existing primary key through the core query planner. Unsupported dedicated scalar indexes produce
warnings and keep the exact general query path.

Identical preparation is repeatable. Definitions are additive: removing an ontology hint does
not drop existing indexes or generated columns. Retire obsolete structures through explicit
PostgreSQL maintenance after coordinating application versions. An interrupted invalid index build
is reported with repair instructions. Low-level `ensureObjectQueryIndexes` and
`prepareObjectTextCounts` remain available for provider-specific maintenance and experiments;
application configuration should use ontology declarations.

### Pages, search and totals

Use `list({ includeTotal: false })` for independently loaded pages. Existing cursor pagination
uses ordered index ranges, including deep pages. A one-field sort index serves both directions: a
descending sort breaks ties in reverse identity order, so its page is the ascending index read
backwards, in two ranges, values then nulls, since nulls sort last either way. Incoming relationship pages can choose an ordered
endpoint scan after a bounded fanout probe; aggregates use their own execution plan.

Search remains literal, case-insensitive substring search, including `%`, `_` and `\` characters.
Trigrams accelerate selective terms; short or very common terms still require scanning. A text
hint provides a compact covering representation for broad exact counts and facets. Its normal path
covers text up to 1024 UTF-8 bytes and each filter up to 128 bytes; longer values remain valid and
are included through an exact overflow path. Sort indexes also separate oversized entries from
the bounded ordered index. No truncation changes results.

To load multiple facet counts and the matching total together:

```ts
const { total, facets } = await sixb.objects(User).query()
  .search("martin", { fields: [User.p.searchText] })
  .facets([{ property: User.p.status, limit: 100 }])
```

`total` counts all matching objects, including those without the facet property. Facet limits
truncate buckets, never the total. Explicit null is a bucket; missing properties are not. Do not
sum truncated buckets to infer the total, or treat an omitted bucket as necessarily zero.
This changes the earlier array-only `.facets()` result; SDK consumers now read `.facets` on the
returned object. The HTTP response adds `total` alongside its existing `facets` member.

Totals and facet buckets are calculated from current objects on each request. No aggregate
state tables, counter triggers or result caches participate in reads or writes. Compact text
indexes can reduce scan work, but broad exact counts still cost CPU on every request, including
repeated identical searches.

Count/facet calculations run `maxConcurrentAggregates` at a time, one by default, including totals
requested with a page ([Work that may last](#work-that-may-last)). Index maintenance still adds
write work; benchmark mixed reads and writes for your workload. Statistics follow bulk loads in the
background (see "Statistics").

The generic whole-document JSON GIN index is removed by migration 055: framework predicates use
property expressions, not whole-document containment. Applications running custom containment SQL
may choose their own suitable index.

See [the reproducible benchmark](benchmarks/README.md) for resources, synthetic data, SDK queries,
concurrent screens, relationship traversal and real projection measurements.
