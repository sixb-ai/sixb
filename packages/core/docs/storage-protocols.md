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
published-row retention, and child-first cleanup of terminal source materializations. Pending rows,
nonterminal sources, and `ontology_commits` are never removed by age.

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
| `ontology_source_roots`, `ontology_source_rows` | retired roots of a superseded materialization, with their rows | 24 h    |
| `ontology_sources`                              | its manifest, once those roots are gone                        | 24 h    |
| `ontology_commits`                              | **nothing** — it grows with every commit                       | —       |

Pending outbox rows and nonterminal sources are live data and are never purged by age. An
abandoned materialization was never published: it is purged whole, without waiting.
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

## Incremental projection materialization

With DuckLake or InMemoryLakeStorage, object and link projections compare pinned dataset versions
and recompute changed roots, including their FK links. Unchanged source values remain available
for conflict resolution and resets. Retention removes only retired root versions.

The first run, unavailable snapshots, ambiguous identities, and a definition change that can alter
what the projection asserts read the whole version, with the same validation rules as a complete
replacement: a new mapping, dataset column, ownership, mapped property or link, link target
supertype, or property every object must hold. Any other change, such as a property nothing maps,
reads only what the dataset changed; at the same dataset version that is nothing, and the run
records the new revisions. Comparing snapshots can still scan the dataset; incremental
materialization does not imply incremental ingestion. Telemetry keeps its batch protocol.

A read of the whole version writes only what it changes when the active source projects the same
dataset with the same kind and ownership. Each live root keeps a hash of its assertions, which an
ontology migration that rewrites the root's rows clears; the read stages the roots whose hash
differs or is cleared, plus any that lack a property every object must hold so the run fails on
them, and stages a deletion for each live root it did not see. A root the read
repeats fails the run. The source then advances as a delta of the active one, and a retry resumes
only a candidate staged from a read of the same kind. Otherwise the read replaces the source.

Run records count **changes read** for incremental attempts and **rows read** for complete reads.
These counters describe input work, not the number of published objects or a recovery cursor.
Unchanged roots are excluded from an incremental run’s commit counts.
