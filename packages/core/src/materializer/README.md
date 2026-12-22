# Ontology Materializer

The Materializer turns source assertions, managed edits, and telemetry points into one effective
Ontology state. It owns semantic planning and commit orchestration; storage providers own durable
state and atomic application.

## Ingresses

```text
projection replacement  -> projections.replace
Action edits            -> edits.commit  (mode: "atomic",   origin: action)
runtime object/link     -> edits.commit  (mode: "atomic" | "continue", origin: runtime)
runtime telemetry       -> telemetry.append (origin: telemetry/runtime)
```

`SixbHost` owns one unbound Materializer. `withScope(...)` closes its mutation port over one validated execution before the typed `objects(...)` SDK or a trusted worker can use it. The host never exposes a raw mutation port. Runtime single calls are atomic; runtime batches use `continue` mode and map per-item outcomes back to caller positions. No ingress appends domain events or writes object, link, or timeseries providers directly.

Committed facts are published from the transactional outbox after the commit resolves.
`OntologyOutboxDispatcher` owns that protocol: ingresses call `notify()` for prompt, non-blocking
in-process delivery; `OntologyMaintenance`, hosted by the orchestrator, catches up the rest.
Publication is best effort — delivery may lag, but a committed fact is never lost.

## Common commit pipeline

```text
normalize + validate intent
  -> derive deterministic identity
  -> validate the execution/authority binding
  -> persist or verify the durable execution
  -> verify run ownership when run-backed
  -> lock the commit's identity, its types and the objects it names
  -> check replay
  -> begin materialization session
  -> resolve effective state
  -> diff against committed state
  -> stage deterministic work
  -> storage applies the work in dependency order and writes its outbox events
  -> finalize ontology commit atomically
  -> advance a run resume checkpoint when required
```

Staged work is an execution plan, never queried as Ontology state: the Materializer plans, and
storage writes every item in phase order and sequences the events. A commit too large to hold in
memory stages and applies by parts (`continues`), its events numbered on from one part to the next. Vector profiles see the changed
objects first, while those still hold their previous values.

## Concurrent commits

Commits that overlap end as if they had run one after the other, whatever the storage. SQLite and
in-memory storage run one write transaction at a time. PostgreSQL runs them side by side, and holds
back those that meet: `materializations.lock` gives it, before anything is read, the types a commit
touches, what it does to each object it names, and the unique values it expects free
(`execution/commit-locks.ts`). What an author found missing is held like what it found: a commit
that `creates` an object waits for those that rely on its absence, and one that `mayCreate` it, such
as a restore, is held as both, since what it finds decides whether the object comes back. An object a
commit only comes to later, such as the other end of a link it deletes, is locked as `streamState`
reads it; a link's target is read `existenceOnly`, so two objects can link to one at once.

A commit that still loses runs again (`withSerializationRetry`): after a deadlock, or after a write
that found its row moved since it was planned. The last attempt runs `alone` on every type it names,
and what it throws is final. A stale expectation is never retried: it is the caller's read conflict.

`testing/concurrent-commits-contract.ts` states what every provider guarantees.

## Durable ownership

```text
run storage       -> execution ownership, lifecycle, progress, and resume checkpoints
ontology storage  -> sources, effective state, telemetry, commits, and outbox
Materializer      -> semantic planning and cross-store transaction orchestration
```

Every ontology commit references its immutable execution through `executionId`. Storage providers enforce that reference. `origin` remains the semantic idempotency and run-correlation key: it says which runtime request, Action, projection chunk, or telemetry batch the commit represents; the execution says under which durable authority it ran. Neither field duplicates the other.

An event carries `correlationId` and `commitId`, not who asked for it or what wrote it: those live once, on the commit's immutable execution, and the commit's lineage reads them there (`eventAttribution`). Authority stays on the execution's `authorizationRef`; only a primitive's id is read from it. Before writing, the Materializer requires an Action or projection origin to name the exact primitive run of its execution (`assertTrustedPrimitiveMutationExecution`).

An object or link event names what changed (`changes`: each property `created`, `updated` or `cleared`) and carries no values. Its stored payload also keeps `values` and `previous`: the values of the properties a view condition or a schedule `.where` reads (`MaterializerContext.ruleProperties`), as the write left them and, for an update, as they were. Delivery decides those rules on them and strips them, so a type no rule reads stores ids alone.

Storage keeps an event once, as its draft: its type and payload. When the outbox claims a row, it rebuilds the event from the draft and its commit (`materializationEvent`), reading the correlation id from the commit's execution. An event therefore cannot disagree with its commit, and a large publication writes that context once instead of once per event.

Run records do not duplicate ontology commit ids or semantic commit history. A projection of objects or links needs no resume checkpoint; projection telemetry stores only its next batch/row checkpoint on the run.

Logical origins are unique in the ontology ledger: one commit per Action run, one per batch ordinal
of a telemetry run or of a projection run, and one, without an ordinal, that ends a projection run. Exact origin lookup is used for correctness; commit
listing is reserved for history and observability.

## Projection sources

A run brings its source to a dataset version in small commits, side by side with edits, and resumes
by comparing what it reads with what the source holds: [`projections/README.md`](projections/README.md).

Projection runs finish only through `projections.finishRun(...)`, including a failure found before
materialization began. Its transaction locks the run, which waits for a commit still landing, then
reads the commit that ends the run, which decides. That commit is checked against the identity stored
on the run, not the deployed definition, so a run pinned to a definition a deploy has since replaced
can still end. Only a telemetry success must match the deployed definition.

A run ends `superseded` when a run of the same projection pinned to a later dataset version is
queued, running, or succeeded, and this one has nothing worth finishing: it has read nothing new and
committed nothing yet, or its last two attempts did neither (`maySupersede` in the projection worker).
The worker checks this on every claim; `finishRun` checks it again under its transaction, since a
newer run that failed in between replaces nothing.

## Managed edits and Actions

```text
ordered edit operations
  -> transaction-local EditWorkingState
  -> update object, link-edge, and link-slot overrides
  -> validate effective objects, endpoints, cardinality, and unique values
  -> diff final working state against commit-start state
  -> plan and write what the operations name
  -> plan and write the links that follow an object, one part after another
  -> finalize one commit
```

`EditWorkingState` is not durable. Its original snapshots remain pinned to the commit start, while
its mutable overrides let operation N+1 observe operation N. In `continue` mode, a rejected
operation rolls back only its working override; provider and infrastructure failures abort the
whole transaction.

An object an edit brings or takes away can have hundreds of thousands of links, whoever asserts them.
They stay out of the working state (`edits/apply-plan.ts`): once the operations applied, the commit
reads `editPartLinks` of them (5,000), writes them with their events, and forgets them before the
next. A projection splits the same work over several commits; an edit cannot, since others see it
whole or not at all, and a link never outlives its object. The links that go lock nothing but the
object itself, so an edit of the objects at their other end does not wait. The commit's result lists
the links of the first part and counts the others (`omittedLinks`).

Unique property values are kept in a table of their own, maintained by every object change: its
plan releases the values the object gives up in the first apply phase and claims those it takes in
the last, so a commit can move values between objects. Storage refuses a claim on a value another
object holds. A `continue` batch checks the same rule first, on the holders it loads with its
state (`edits/unique-values.ts`), so only the colliding item fails.

The artifacts objects hold are indexed the same way, so the objects that hold an artifact can be
found from it: one row per artifact and top-level property, wherever the artifact sits in the
value. An object change drops the rows its properties give up and adds those they take, so a
delete drops every row and an object a projection brings back takes its rows again. No row ever
conflicts.

An object only takes an artifact that exists (`edits/artifact-refs.ts`): the commit looks every
artifact its operations name up before its transaction, and the edit pass refuses one an object did
not already hold. A runtime commit also names the artifacts its writer may not change, which the
pass refuses with the same error, so a write never tells them from missing ones.

Action-backed edits carry the run's terminal record. The commit validates the trusted Action
execution and the record's `executionId`, then inserts the record in its own transaction before new
work, so edits never land without the run that made them and a run id commits once: a second insert
for it fails the commit. An exact replay returns the stored commit and inserts nothing; the carried
record is not part of the commit's intent. The edits' semantic result lives only in the ontology
commit, correlated by Action origin; the Action run is not a second commit ledger.

## Telemetry append

```text
canonical telemetry points grouped by object
  -> compare and plan bounded point chunks
  -> update latest values in the object working state
  -> resolve and diff the effective object once
  -> plan and finalize one batch commit
```

Projection telemetry additionally verifies the durable projection execution and advances its
resume checkpoint in the same transaction as ontology commit finalization. The ontology commits
are the authoritative batch ledger. Physical source-row counts, including skipped rows, remain
distinct from canonical point counts.

A run's first batch may start past row 0, after the rows its projection already applied
(`countAppliedRows` in the projection worker): the checkpoint's row offset is a position in the
version, and the run's progress counts the rows it read. Later batches continue from the checkpoint,
so a resumed run never chooses its start again.

Telemetry success requires an exhausted checkpoint. A truly empty immutable input is completed
explicitly without manufacturing an ontology batch commit; the empty checkpoint transition and run
finish still commit atomically.

## Module boundaries

- `edits/`, `projections/`, `telemetry/`: use-case-specific orchestration and planning.
- `effective/`: pure resolution, validation, diff, and event construction.
- `execution/`: storage-neutral plan execution, replay, retry, and run correlation.
- `shared/`: normalization, identity, batching, and chunking primitives.
- `storage/ontology/`: durable ontology commit, source, materialization, and outbox contracts.

Keep use-case entrypoints explicit. Share mechanics only after they have identical semantics; do
not hide projection chunks, edit continuation, or telemetry batching behind a generic
workflow engine.

## Vector profiles

The SDK's explicit `index()` captures an internal `PreparedObjectVector`: object/profile identity,
configuration and source fingerprints, canonical input text, object revision and current vector
commit id. Source values stay local to preparation rather than being copied into the write payload.
Text is ordered JSON pairs of source names and values; missing/null values become `null`, while
empty strings remain distinct. The configuration includes an encoding version.

The configured model runs outside the transaction. Atomic edits then verify the object revision,
source/configuration fingerprints and vector commit id before storing validated float32 values.
An unrelated edit may conservatively reject in-flight indexing even when an existing vector remains
valid. A provider failure leaves the current representation untouched and is never retried here.
Effective-state changes invalidate affected profiles in the same transaction as the object write.
