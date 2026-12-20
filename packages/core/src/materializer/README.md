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

Staged work is an execution plan, never queried as Ontology state. Edits and telemetry stage it on
their session; a projection replacement stages it on the candidate's durable plan (below). Either
way the Materializer plans and storage applies: it validates cardinality, writes every item in
phase order and sequences the events, so planned rows are not read back to be sent again. Vector
profiles see the changed objects first, while those still hold their previous values.

## Concurrent commits

Commits that overlap end as if they had run one after the other, whatever the storage. SQLite and
in-memory storage run one write transaction at a time. PostgreSQL runs them side by side, and holds
back those that meet: `materializations.lock` gives it, before anything is read, the types a commit
touches, what it does to each object it names, and the unique values it expects free
(`execution/commit-locks.ts`). What an author found missing is held like what it found. An object a
commit only comes to later, such as the other end of a link it deletes, is locked as `streamState`
reads it; a link's target is read `existenceOnly`, so two objects can link to one at once.

A commit that still loses runs again (`withSerializationRetry`): after a deadlock, or after a write
that found its row moved since it was planned. The last attempt runs `alone` on every type it names,
and what it throws is final. A stale expectation is never retried: it is the caller's read conflict.

`testing/concurrent-commits-contract.ts` states what every provider guarantees.

## Durable ownership

```text
run storage       -> execution ownership, lifecycle, progress, and resume checkpoints
ontology storage  -> sources, replacement plans, effective state, telemetry, commits, and outbox
Materializer      -> semantic planning and cross-store transaction orchestration
```

Every ontology commit references its immutable execution through `executionId`. Storage providers enforce that reference. `origin` remains the semantic idempotency and run-correlation key: it says which runtime request, Action, projection replacement, or telemetry batch the commit represents; the execution says under which durable authority it ran. Neither field duplicates the other.

An event carries `correlationId` and `commitId`, not who asked for it or what wrote it: those live once, on the commit's immutable execution, and the commit's lineage reads them there (`eventAttribution`). Authority stays on the execution's `authorizationRef`; only a primitive's id is read from it. Before writing, the Materializer requires an Action or projection origin to name the exact primitive run of its execution (`assertTrustedPrimitiveMutationExecution`).

An object or link event names what changed (`changes`: each property `created`, `updated` or `cleared`) and carries no values. Its stored payload also keeps `values` and `previous`: the values of the properties a view condition or a schedule `.where` reads (`MaterializerContext.ruleProperties`), as the write left them and, for an update, as they were. Delivery decides those rules on them and strips them, so a type no rule reads stores ids alone.

Storage keeps an event once, as its draft: its type and payload. When the outbox claims a row, it rebuilds the event from the draft and its commit (`materializationEvent`), reading the correlation id from the commit's execution. An event therefore cannot disagree with its commit, and a large publication writes that context once instead of once per event.

Run records do not duplicate ontology commit ids or semantic commit history. Replacement projections need no resume checkpoint; projection telemetry stores only its next batch/row checkpoint on the run.

Logical origins are unique in the ontology ledger: one commit per Action run, one per replacement
run, and one per telemetry run/batch ordinal. Exact origin lookup is used for correctness; commit
listing is reserved for history and observability.

## Projection replacement

```text
dataset entries
  -> staging source candidate
  -> ready source candidate
  -> plan the candidate, outside any transaction, page by page
  -> commit transaction: refresh the plan, apply it, activate the candidate, finalize the commit
```

Source ingress is sealed before commit time is assigned. Activation and ontology commit
finalization are atomic; the projection run stores no separate commit pointer.

The plan is built outside the commit transaction, which refreshes it, then applies it. The plan is
durable and belongs to the candidate:

```text
open      -> the candidate's identities: its entities and those of the roots it replaces
plan      -> each page reads its state in one snapshot, records the revision of what it read,
             and stages the resulting work; links are planned after objects, then extended to
             the links of newly planned objects whose existence flips and to the members of
             newly changed scopes
refresh   -> in the commit transaction: a planned identity whose inputs a commit touched since
             is planned again, with the links that commit brought into the plan; a few are
             planned right there, more are given back to a round outside the transaction
apply     -> only a plan that refresh found fresh; the commit reports its planned counts
```

An identity's revision covers everything its plan read: an object's effective row, override and
latest telemetry; a link's effective row, edge and slot overrides, live source, and the existence
of both endpoints (the whole revision of an endpoint the plan decides, whose planned existence
follows it).

Every commit records the entities whose plan inputs it changed, its touches: the objects whose row,
override or telemetry it wrote, the links whose row or edge override it wrote or whose live source
assertion its activation moved, and the scopes whose slot override it wrote. When no commit of the
project landed since the plan last proved fresh, refresh checks nothing; otherwise it reads again
only the revisions of identities those commits touched (a link also through its scope and both
endpoints), so its cost follows the commits, not the plan. A plan older than the touches storage
still keeps (PostgreSQL purge can race a plan's opening) is checked whole.

A refresh that finds no more stale identities than `transactionReplanRows` (one state page) plans
them inside the commit transaction, which holds the types it reads alone, and commits. More are given
back to another round outside it. A commit that keeps finding many stale identities gives the
delivery back after three rounds; the next delivery resumes the same plan, as does any redelivery
of the run, unless the active source the plan replaces moved meanwhile: the plan then starts over.
Storage keeps a plan while its candidate is ready and maintenance deletes it afterwards, before the
candidate itself, along with the touches no ready plan still needs.

An object an edit created exists through its `create` override, whatever the source holds. A
projection with `.whenMissing("remove")` hands that existence to its source once the source was
read after the edit: given the read time (`sourceReadAt`, which the worker resolves from the
dataset version's lineage), the plan rewrites the `create` of an object written before it, and
missing from the candidate, as a `patch`, in the same commit. The object then goes like any object
its source withdraws, and its edited values stay dormant until the row comes back. `open` adds the
created objects no live root asserts; those a live root asserts are planned with their root. That
holds for a delta too: an object no live root asserts is missing from the whole version unless the
delta adds it, and one a live root asserts is decided only when the delta replaces that root.

The commit time is fixed when the plan opens: every planned row carries it as `updatedAt`, every
planned event as `occurredAt`. A resumed plan keeps it, so a publication that commits later than
it opened, after retries, stamps its writes with that earlier time, even over an edit committed in
between. Commit order is the order of the ontology ledger and the outbox, never these timestamps.

A candidate belongs to its run, not to the delivery that staged it:

```text
delivery fails transiently -> candidate stays with the run
next delivery              -> adopts it: ready is published as is, staging resumes at its last root
run ends without success   -> finishRun abandons it in the same transaction
maintenance                -> deletes abandoned candidates whole, without retention
```

An adopted candidate staged against another delta base is abandoned and replaced, since its roots
describe a different change. Staging resumes by reading the entries again from the start, which is
sound because they are deterministic for the pinned dataset version and definition.

Projection runs finish only through `projections.finishRun(...)`, including a failure found before
materialization began. For a replacement run, its transaction locks the run, which waits for a
commit still landing, then reads that commit, which decides: a run whose commit landed ends
`succeeded`, whatever the caller asked, and one without a commit cannot succeed. The commit is
checked against the identity stored on the run, not the deployed definition, so a run pinned to a
definition a deploy has since replaced can still end. Any other end releases the run's candidate
before the fenced run transition. Only a telemetry success must match the deployed definition.

A replacement run ends `superseded`, without materializing, when a run of the same projection
pinned to a later dataset version is queued, running, or succeeded, and the run has nothing worth
finishing: it has read nothing new yet, or its last two attempts read nothing new (`maySupersede`
in the projection worker). The worker checks this on every claim; `finishRun` checks it again under
its transaction, since a newer run that failed in between replaces nothing, and releases the
candidate like any other end without success.

## Managed edits and Actions

```text
ordered edit operations
  -> transaction-local EditWorkingState
  -> update object, link-edge, and link-slot overrides
  -> validate effective objects, endpoints, cardinality, and unique values
  -> diff final working state against commit-start state
  -> plan and finalize one commit
```

`EditWorkingState` is not durable. Its original snapshots remain pinned to the commit start, while
its mutable overrides let operation N+1 observe operation N. In `continue` mode, a rejected
operation rolls back only its working override; provider and infrastructure failures abort the
whole transaction.

Unique property values are kept in a table of their own, maintained by every object change: its
plan releases the values the object gives up in the first apply phase and claims those it takes in
the last, so a commit can move values between objects. Storage refuses a claim on a value another
object holds. A `continue` batch checks the same rule first, on the holders it loads with its
state (`edits/unique-values.ts`), so only the colliding item fails.

The artifacts objects hold are indexed the same way, so the objects that hold an artifact can be
found from it: one row per artifact and top-level property, wherever the artifact sits in the
value. An object change drops the rows its properties give up and adds those they take, so a
delete drops every row and an object a projection brings back takes its rows again. No row ever
conflicts, and the index is no plan input.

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

Telemetry success requires an exhausted checkpoint. A truly empty immutable input is completed
explicitly without manufacturing an ontology batch commit; the empty checkpoint transition and run
finish still commit atomically.

## Module boundaries

- `edits/`, `projections/`, `telemetry/`: use-case-specific orchestration and planning.
- `effective/`: pure resolution, validation, diff, and event construction.
- `execution/`: storage-neutral plan execution, replay, retry, and run correlation.
- `shared/`: normalization, identity, batching, and chunking primitives.
- `storage/ontology/`: durable ontology commit, source, replacement plan, materialization, and
  outbox contracts.

Keep use-case entrypoints explicit. Share mechanics only after they have identical semantics; do
not hide projection candidate lifecycle, edit continuation, or telemetry batching behind a generic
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
