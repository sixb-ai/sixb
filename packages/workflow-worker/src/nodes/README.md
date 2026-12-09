# Step attempts and sleeps

How a step tries again, times out, and how a run sleeps, without holding a worker between two
attempts or while it sleeps. Public behavior: `docs/workflows/runs.md`.

## One node run per step

A step's attempts share its node run (`<runId>:node:<index>`). The row holds `attempt`, the attempt
the node is on, `error`, the latest failed attempt's error (kept while the next attempt runs,
cleared when the node succeeds), and `earlier_errors`, the ten most recent before it.
`nodes.retry` moves a running node to its next attempt; any write that replaces `error` (a retry,
`finish`, a cancel) moves the old one into `earlier_errors` (`withEarlierError`, and the same rule
in SQL for a cancel). Those writes read the node's lock columns only, never its input. The happy path writes what it
always did: `start`, then `finish`.

## The attempt loop (`step-node-executor.ts`)

- Each attempt runs the handler, then validates its output. An error is retried when attempts are
  left and `isRetryableStepError` (core `workflows/retry.ts`) says so: it reads the error and its
  causes, outermost first, and the first that decides wins (a `WorkflowStepError` with `retryable`,
  a non-retryable Sixb code, a failed action run with a non-retryable failure).
- The wait is `stepRetryDelayMs`: 2 s ×4, capped, minus up to half at random.
- Under `IN_PROCESS_RETRY_MAX_MS` (10 s) the worker records the attempt and waits on a timer that
  the worker's signal cuts short. A stop leaves the node running on its new attempt; recovery runs
  that attempt.
- From 10 s up, the attempt is recorded the same way, then the run parks with `reason: "retry"`
  and the wake time. A worker that stops between the two leaves the node running on its next
  attempt, which recovery runs at once: the backoff is lost, not the attempt. The resume
  (`createForTimedResume` in `workflow-run-session.ts`) takes the run and moves the node back to
  running in one transaction, then runs the node from its recorded attempt, on the input it
  recorded (`restore`): a mapper that reads the clock or makes an id is not called again.
- A worker that stops is not a failed attempt: an abort is rethrown before anything is counted, so
  `attemptKey` (`<runId>:<nodeKey>:attempt:<n>`) is the same when the attempt runs again. Its
  `attempt` segment is no kind of id the engine derives (`:node:`, `:action:`), so no node key, an
  `action` step included, makes it another record's id.

Action nodes and agent steps keep one attempt: an action run id replays its recorded failure, and
the agent worker fails the node and the run in one transaction.

## Time limits

`timeoutMs` races the attempt against a timer. At the deadline the timer settles the race with
`workflow.step_timeout` (retryable: a slow provider is the usual cause) before it aborts the
attempt's signal, so the attempt's own error never replaces it. The attempt gets
`bindToAttempt(sixb, deadline)` (`execution/attempt-facade.ts`): a proxy over every capability the
attempt reaches through `sixb`, at once or through a promise (a facade, a query builder, the client
`sixb.connector()` resolves to), that throws the deadline's error from each call after it. Plain data
and definitions (a `kind` and an `id`) come back as they are, so they keep their identity and
clone; frozen properties pass through, as a proxy requires. Calls made before the deadline go on.
The abandoned promise is kept from rejecting unhandled, and the abandonment is logged once.

A proxy rather than a check where the runtime writes: what the attempt can reach includes clients
of third-party SDKs a connector hands out, which no runtime write path sees. A function that looks
`sixb` up in a WeakMap of its own, outside the facade, gets the proxy and finds nothing.

`timeoutMs` is at most 2,147,483,647 ms, the longest timer the runtime keeps; the backoffs and
`.sleep(ms)` at most 100 years, so a wake time stays a valid date. Both are checked when the step
or workflow is defined.

## Sleeps (`sleep-node-executor.ts`)

A sleep's wake time is computed once, in `prepare`, and recorded as the node's input `{ until }`.
A mapper must return a valid `Date` or an ISO 8601 time with its offset; anything else, a time
without an offset included, fails the node at once.
A run recovered with its sleep node still running reads it back through the executor's `restore`
hook instead of computing it again, which `WorkflowNodeRunner` calls for any node a recovery picks
up. The sleep parks with `reason: "sleep"`; its resume finishes the node in the transaction that
takes the run, and the next node gets the output of the node before the sleep.
