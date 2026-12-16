# Vector indexing

A named profile identifies a derived representation, separate from object properties.

Indexing sends embedding purpose `document`; search sends `query`. The execution wrapper preserves
that role through model resolution, admission and accounting. Symmetric providers may ignore it.

Each caller sets its own deadline; the execution wrapper adds none. A search has someone waiting
and gives up after 30 seconds. Indexing, automatic or explicit, waits five minutes: the provider
bills a call whose response is abandoned, and an abandoned automatic call is a terminal failure.

Vector candidates may come from filters, traversals, explicit refs or set operations. Canonical
validation requires one concrete result type and admits every intermediate type, edge and source
property. Model lookup uses that resolved result type, not the query's initial type. SQL ranks the
eligible set after link and property authorization; it never filters a global top-k afterward.

```text
Effective object change → invalidate stale vector + persist latest intent (one transaction)
Commit wake-up (or orchestrator maintenance pass) → `vector.index` job
Orchestrator's job worker → project AI admission → provider → save result → fenced commit
```

`materializer/effective/vector-indexing.ts` compares effective source fingerprints after projection
conflict resolution, including managed overrides. New objects schedule every profile. Unrelated
changes schedule nothing. Deletion removes intent; each new generation replaces the old id.
There is no historical scan or configuration-only backfill.

The job owns the claim's lease. Ontology storage owns intent keyed by project/object/profile, plus
its generation id and `pending → running → ready` state. Dispatch has a separate due time so long
backlogs cannot starve later entries. `indexing-dispatch.ts` puts a job for due intent after every
commit in the committing process and pushes its due time 30 seconds out; the orchestrator's
maintenance pass drains the same path, so intent a crash left undispatched waits at most one pass.
Asking for the same generation twice is safe.

`indexing.ts` exposes only a core-owned processing capability. Kernel authority cannot bind the
public domain SDK. `ontology.indexVectors` authorizes only the persisted results of its work item or durable group.
The Materializer checks membership, identity, values and each object/vector revision in the transaction. Execution provenance
references the source ontology commit; requester and groups are empty, so only project budgets apply.

The durable `running` fence precedes admission, so superseded work cannot reserve budget. The
provider starts only after both succeed. An admission rejection returns work to pending for retry.
`running` work taken over after its worker's lease lapsed has an uncertain provider outcome: fail
visibly through `onError`, never silently repeat inference. The provider may have billed a lost response. Failures remain inspectable until superseded, explicitly indexed, or retried with `retryFailed`.

A provider that rejects the credentials or the model (401, 403, 404) would reject every call, so
the group's calls not yet sent fail with the rejected one, in one report. A rejected input (400)
fails only its own call.

A 429 is the one provider answer that sends the same call again: the provider refused it before
doing any work, so nothing was billed. The group goes back to `pending`, whole, and waits at least
the provider's `retry-after` and half as long as it has been refused so far, at most five minutes,
plus jitter so groups refused together do not return together. The pending rows keep the refusal as
their `error`, dated from the first one; a group still refused after a day fails as
`vector.rate_limited`.

The refusal also pauses its model in the process (`rate-limit-pause.ts`) until the refused group is
due again. Other groups for that model wait without a claim, admission, write or call. The pause
remembers when the model began refusing, until a call is accepted; a group fails once either it or
its model has been refused for a day, so a lasting limit fails the groups the pause held back too.

A day of refusals means a run with no gap: refused work returns minutes after it is due, so a
refusal more than ten minutes after the last wait ended starts a new run, for the group and the
model alike. A worker outage, a budget wait (which clears the refusal) or a group whose objects
changed meanwhile never inherit an old run's deadline.

Persist `ready` values before committing. On unrelated edits, reprepare the object revision and reuse
those values. Source changes, deletion/recreation, or configuration mismatch discard obsolete work.
A vector-only commit never schedules itself. Manual indexing remains available through authorized
SDK executions; its valid result also makes a waiting job unnecessary.

Projection replacement assigns `batchId` within each materialization page: same object type,
profile, configuration and source commit, at most 64 members / 64 KiB of serialized source text.
Membership is stored alongside intent in the activation transaction; there is no fill timer, process
buffer or cross-run aggregation. An oversized text is isolated, never truncated.

Dispatch uses the group id. Processing reads current members, drops obsolete work, and splits them
to the adapter's optional `EmbeddingModel.batching` count / UTF-8 byte bounds. Unknown bounds or
oversized inputs use individual calls. Search, explicit indexing and managed edits stay individual.
Each actual provider request produces one usage/cost record, under the project's group execution.
Admission claims all prepared members atomically before reserving budget; a superseded member
aborts that claim. Results become ready atomically for surviving members, then publish together in
one materialization transaction. PostgreSQL groups vector writes and intent cleanup in SQL; SQLite
reuses prepared statements within that transaction. Every object and vector retains its own revision
fence. A conflict rolls back publication and reprepares the current subset without inference. After
three conflicts, individual publication lets stable peers finish while contended members are deferred.
Every delivery takes a group's members as they stand: pending members are embedded in groups,
ready members publish together, and running members fail with an unknown outcome. A deferral comes
after publishing what is ready, and the next delivery sends the members still pending as a group.

Network calls never hold storage transactions. Applications without projections do not start this
indexing consumer. Byte bounds are conservative transport eligibility, not the accounting layer's
token estimate; they do not reject or truncate a text that can still be sent individually.

Terminal failures persist a canonical `SixbFailure` on each member, then report the group to
`onError` once, with a `count`: `vector.model_unavailable`,
`vector.response_invalid`, `vector.provider_failed` for any other provider rejection,
`vector.rate_limited` once the 429 deadline passes, or `vector.outcome_unknown` for interrupted
calls. Unclassified failures use `internal.unexpected`. A failed row never retries by itself:
`retryFailed` puts a type's failed rows back to pending under new ids, because the job store keeps
a finished job's key for a day, and members of one group share a new group. Accounting uses
`ModelExecutionSession`.
