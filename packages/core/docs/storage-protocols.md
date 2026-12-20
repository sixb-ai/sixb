# Storage protocols

For contributors working on Sixb internals. Application setup and usage are documented in the
[public documentation](../../../docs/README.md).

## Events and work

Events and background work live in different places — keep them distinct.

| | Broker | Storage |
| --- | --- | --- |
| Shape | Append-only event log | Rows a worker claims with a lease |
| Purpose | Records what happened, fans out to subscribers | Holds requested work until it ends |
| Operations | `append`, `read`, `latestCursor`, `subscribe` | `claimNext`, `renew`, `handBack`, then the run's own ending |
| Carries | Domain [events](../../../docs/websockets/overview.md#domain-events) (`object.created`, `object.updated`, `telemetry.appended`, `link.created`, `sync.run.finished`, …) | Runs in their own tables, and every other kind of work in `jobs` |
| Replayable | Yes — retained, ordered history | No — a row ends once |

For ontology facts, the operational database is authoritative: the Materializer writes
`ontology_commits` and `ontology_outbox` atomically before best-effort broker publication. The
broker is the retained delivery/read surface. Requested work is a row in the same database, written
in the transaction that asks for it, so it never waits on a second system.

Storage providers must preserve bounded outbox claims, lease-fenced settlement, retry summaries,
published-row retention, and child-first cleanup of the source roots earlier releases retired.
Pending rows, live roots, and `ontology_commits` are never removed by age.

`ObjectStorage` and `TimeseriesStorage` are read models. Actions, runtime CRUD, projections, and
telemetry all write through the Materializer and its private `OntologyStorage.materializations`
protocol. Providers must not expose an event-to-row writer or interpret domain events as storage
commands.

The required `storage.ping()` readiness check must be lightweight and read-only. It must not open a
write transaction, run migrations, or acquire a migration/advisory lock. Schema validation is a
separate cached check and retries failures with a cooldown.

## Retention tables

The orchestrator purges expired rows every 60 seconds, in the same maintenance pass that
catches the outbox up.

| Table                                           | Purged                                                         | Default |
| ----------------------------------------------- | -------------------------------------------------------------- | ------- |
| `ontology_outbox`                               | published rows                                                 | 24 h    |
| `ontology_source_roots`, `ontology_source_rows` | retired roots an earlier release left, with their rows | 24 h    |
| `ontology_sources`                              | a version's record, once it holds no root                      | 24 h    |
| `ontology_commits`                              | **nothing** — it grows with every commit                       | —       |

Pending outbox rows are live data and are never purged by age. A version an earlier release
abandoned was never published: it is purged whole, without waiting.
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
