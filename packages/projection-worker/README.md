# @sixb/projection-worker

Worker for materializing committed dataset versions into the Sixb ontology.

The worker claims a queued projection run straight from its row in storage. The run pins the dataset version and projection identity; the worker validates their link, then routes replacement or telemetry input through the internal ontology mutation runtime.

## Responsibilities

- settle a claimed run whose projection revision has moved on, before reading lake state
- validate the pinned projection and dataset-version identity
- fence every commit with the token its claim returned
- read the exact committed dataset version from lake storage
- bring object and link sources to that version in small commits, through the Materializer
- append telemetry in resumable fixed physical batches
- hand a transiently failed run back with its progress, to be claimed again after a backoff; end the run only on a confirmed outcome

## Usage

`sixb dev` starts this worker automatically when projections are registered in the loaded runtime.

For custom hosts or focused tests, start it explicitly:

```ts
import { ProjectionWorker } from "@sixb/projection-worker"

const worker = new ProjectionWorker(sixb)
await worker.start()
```

## Notes

- An object or link run applies its version in commits of about 1,000 rows, and readers see each one
  as it lands. An attempt reads the version again from the start, and skips what the source already
  holds: see [how a source is applied](../core/src/materializer/projections/README.md).
- What the version no longer holds is withdrawn once the rest is read.
- Telemetry resumes from its durable physical row offset and batch ordinal; terminal success
  requires a separately persisted EOF observation.
- The run's lease owns liveness; the opaque execution token fences every durable write.
- Retryable failures use capped exponential backoff. An object or link run whose attempts stop
  getting further for an hour gives up (`replacement-stall.ts`); a telemetry run goes on trying.
- Semantic outcomes live in `ontology_commits`; run records contain lifecycle and physical progress.
- A projection that maps `userRef.fromEmail` or `userRef.fromId` reads the member directory once
  per run, before its first row, so every row of the run resolves against the same members. It
  needs auth storage.
- `groupRef.fromId` reads nothing: a run stores the ids its column holds, defined or not. A group
  the code adds later then works without a run, and one it removes needs none either.

## Vector indexing

Vector profiles are indexed by `vector.index` jobs, which this worker does not run: model latency
and AI limits would hold a projection's slot. `vectorIndexingJobHandlers(sixb)` hands them to the
orchestrator's job worker, which runs up to 8 jobs at once.

The Materializer records coalesced intent with each effective source change. The process that
commits it asks for a job keyed by the projection group id (or individual generation id) right
after the commit; the orchestrator's maintenance pass asks again for whatever a crash left behind.
See the [internal indexing contract](../core/src/objects/vectors/README.md).

## Development

```bash
bun --filter @sixb/projection-worker typecheck
bun test packages/projection-worker/tests/run-projection-job.test.ts
bun test packages/projection-worker/tests/worker.test.ts
bun --filter @sixb/projection-worker build
```
