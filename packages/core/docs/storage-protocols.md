# Storage protocols

For contributors working on Sixb internals. Application setup and usage are documented in the
[public documentation](../../../docs/README.md).

## Events and work

Events and background work are both in storage, and answer different questions — keep them distinct.

| | Event log (`storage.events`) | Work |
| --- | --- | --- |
| Shape | Append-only log | Rows a worker claims with a lease |
| Purpose | Records what happened, for whoever follows | Holds requested work until it ends |
| Operations | `append`, `read`, `lastBefore`, `end` | `claimNext`, `renew`, `handBack`, then the run's own ending |
| Carries | Domain [events](../../../docs/websockets/overview.md#domain-events) (`object.created`, `object.updated`, `telemetry.appended`, `link.created`, `sync.run.finished`, …) | Runs in their own tables, and every other kind of work in `jobs` |
| Replayable | Yes — retained, ordered history | No — a row ends once |

An event is written in the transaction that caused it: the Materializer writes `ontology_commits` and
the commit's events together, and a run's event goes with the change of its row. Requested work is a
row in the same database, written in the transaction that asks for it. Neither waits on a second
system.

The rule that decides what the broker may carry: if losing it loses data or a run, it is in storage;
if losing it only makes a screen read again, it is on the broker.

### The event log

`EventLogStorage` (`src/storage/events/types.ts`) states what every provider guarantees, and
`runEventLogStorageContractSuite` proves it:

- events exist if, and only if, the transaction that appended them commits;
- every reader sees one order, in which what was committed before a transaction began comes before
  what it wrote;
- a reader at a cursor receives every event that commits later, and no transaction delays another's;
- an idempotency key keeps one event for as long as the log holds it, and a repeat returns it;
- a reader is told of a gap: a cursor whose next event was trimmed, or that the log did not give, has
  expired;
- a page of some types moves past the events it left out.

A provider that runs one transaction at a time numbers events as they are written. PostgreSQL
numbers them when somebody reads, in the order of their commits: see
[its README](../../../storage/pg/README.md#event-log). Cursors are opaque outside
`src/storage/events/cursor.ts`.

### Run logs

`LogStorage` (`src/storage/run-logs/types.ts`) keeps what runs logged, in the order it was appended, with
the same cursor rules; `runLogStorageContractSuite` proves it. Lines belong to no transaction, so a
transaction has no `logs`: what a run logged before it failed is what explains the failure. Nothing
is notified either, since a project may log far more than it changes: `sixb.logs.subscribe` looks for
new lines every second while somebody follows them.

## Ontology storage

Cleanup removes the source roots earlier releases retired, children first. Live roots and
`ontology_commits` are never removed by age.

`ObjectStorage` and `TimeseriesStorage` are read models. Actions, runtime CRUD, projections, and
telemetry all write through the Materializer and its private `OntologyStorage.materializations`
protocol. Providers must not expose an event-to-row writer or interpret domain events as storage
commands.

## Readiness

The required `storage.ping()` readiness check must be lightweight and read-only. It must not open a
write transaction, run migrations, or acquire a migration/advisory lock. Schema validation is a
separate cached check and retries failures with a cooldown.

## Retention tables

The orchestrator purges expired rows every 60 seconds.

| Table                                           | Purged                                                         | Default |
| ----------------------------------------------- | -------------------------------------------------------------- | ------- |
| the event log                                   | events past its age, and the oldest past 256 MiB, or past 2 GiB while the orchestrator has not read them | 2 days  |
| the run logs                                    | lines past `observability.logs.retention`                      | 30 days |
| `ontology_source_roots`, `ontology_source_rows` | retired roots an earlier release left, with their rows         | next pass |
| `ontology_sources`                              | an earlier release's version, once it holds no root            | next pass |
| `ontology_commits`                              | **nothing** — it grows with every commit                       | —       |

A version an earlier release abandoned was never published: it is purged whole.
Size the disk with `ontology_commits` in mind: the pre-0.1 line has no purge for it.

## Maintenance heartbeat

`maintenance_heartbeats` holds one row per project and owner, `orchestrator` or `embedded`. A loop
rewrites its row whole, at start, as each pass ends and every 30 seconds, so a pass the code no longer
runs leaves it. Nothing purges a row: a project that stops using an orchestrator deletes its row, or
`/api/status` keeps reading it as stale.

## Lake retention runs

`lake_retention_runs` holds one row per project: when the last automatic run started and ended, and
whether it failed. The worker rewrites it at both moments, and it is the only proof that one runs:
a job's row is gone once it is purged. A write that fails loses that account of the run, never the
run.

## Sequenced dataset writes

Direct snapshot/append sessions and SQL-transform writes to sequenced datasets are rejected. Writes use the merge path to preserve source ordering.

## Object and link projections

A run applies its dataset version in small commits. `materializer/projections/README.md` says how it
resumes, what makes entries wait, and how large a commit is.

With DuckLake or InMemoryLakeStorage, a run reads what the dataset changed since the version its
source holds, and recomputes those roots, including their FK links.

The first run, unavailable snapshots, ambiguous identities, and a definition change that can alter
what the projection asserts read the whole version: a new mapping, dataset column, ownership, mapped
property or link, link target supertype, or property every object must hold. Any other change, such
as a property nothing maps, reads only what the dataset changed; at the same dataset version that is
nothing, and the run records the new revisions. Comparing snapshots can still scan the dataset.

A read of the whole version writes only what it changes. Each root keeps a hash of its assertions,
which an ontology migration that rewrites the root's rows clears. The read skips the roots whose hash
it finds again, except those that lack a property every object must hold, so that the run fails on
them, and deletes the roots it did not see. A root the read repeats fails the run.

Telemetry keeps its batch protocol.

Run records count **changes read** for incremental attempts and **rows read** for complete reads.
These counters describe input work, not the number of published objects or a recovery cursor.
Unchanged roots are excluded from an incremental run’s commit counts.
