# @sixb/projection-worker

Worker for materializing committed dataset versions into the Sixb ontology.

The worker claims a queued projection run straight from its row in storage. The run pins the dataset version and projection identity; the worker validates their link, then routes replacement or telemetry input through the internal ontology mutation runtime.

## Responsibilities

- settle a claimed run whose projection revision has moved on, before reading lake state
- validate the pinned projection and dataset-version identity
- fence every commit with the token its claim returned
- read the exact committed dataset version from lake storage
- stage and atomically activate object/link replacement snapshots through the Materializer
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

- Object/link projections are authoritative replacement snapshots: missing source assertions are
  withdrawn when the candidate activates.
- Replacement staging remains invisible until one atomic activation commit succeeds.
- Telemetry resumes from its durable physical row offset and batch ordinal; terminal success
  requires a separately persisted EOF observation.
- `QueueDelivery` owns liveness; the opaque execution token fences every durable write.
- Retryable failures use capped exponential backoff and remain retryable without an attempt limit.
- Semantic outcomes live in `ontology_commits`; run records contain lifecycle and physical progress.
- A projection that maps `userRef.fromEmail` or `userRef.fromId` reads the member directory once
  per run, before its first row, so every row of the run resolves against the same members. It
  needs auth storage.

## Vector indexing

When vector profiles are declared, the same process hosts a separate `queues.vectorIndexing`
consumer. `vectorConcurrency` bounds its concurrent calls (default 4), independently of projection
`concurrency`. No extra worker command is needed. Both consumers participate in start/stop/wait.

The Materializer records coalesced intent with each effective source change. The process that
commits it enqueues the projection group id (or individual generation id) right after the commit;
the orchestrator's maintenance pass re-dispatches whatever a crash left behind. This worker only
consumes the queue. See the [internal indexing contract](../core/src/objects/vectors/README.md).

## Development

```bash
bun --filter @sixb/projection-worker typecheck
bun test packages/projection-worker/tests/run-projection-job.test.ts
bun test packages/projection-worker/tests/worker.test.ts
bun --filter @sixb/projection-worker build
```
