# One run at a time per key

A workflow started on every change of an email thread can have several runs of one thread at
once, each reading and writing the same thread. `.concurrency()` makes them take turns:

```ts
// workflows/classify-thread.ts
export const classifyThread = defineWorkflow("classify-thread")
  .input({ thread: ref(EmailThread) })
  .concurrency({ key: ({ input }) => input.thread.primaryId, limit: 1 })
  .when(threadChanged, ({ event }) => ({
    thread: { objectTypeId: EmailThread.id, primaryId: event.object.primaryId },
  }))
  .then(loadThread)
  .then(classify)
```

| Option | Default | |
| --- | --- | --- |
| `key` | none: one limit for the whole workflow | A string read from the input, once, when the run is requested |
| `limit` | `1` | Runs of one key in progress at once |
| `join` | `false` | A request joins the run of its key that has not started yet |

- Runs in progress are running or waiting: a run waiting for a review still holds its key.
- The other runs of the key stay queued and start in the order they were requested. When a run ends,
  succeeded, failed or cancelled, the next one starts.
- A key belongs to its workflow. Another workflow keyed by the same thread is not held back, so a
  workflow can request another one with the same key.
- A held run says so on its page in the Console: "Waits for the other run on T-1042 to finish.", or
  "Waits for 2 other runs with the same key to finish." when the run names no object.

## Join a run that has not started

Three changes to one thread arrive within 10 seconds, while the first run classifies it:

| | Runs |
| --- | --- |
| `limit: 1` | Three, one after another |
| `limit: 1, join: true` | Two: the first, and one more that the second and third changes share |

With `join: true`, a request for a key that already has a run waiting to start returns that run.
That run had not read the thread yet, so it covers the later changes too.

- `sixb.workflows.request` returns the joined run's `runId`, with `created: false`.
  `POST /api/workflows/:workflowId/runs` returns the joined run's `runId`.
- Schedule triggers join the same way.
- The joined run runs as whoever requested it first. A request that joins gets its id back and
  starts nothing.
- Asking again with the run id a joined request passed, or a trigger delivered again, returns the
  run it joined, even after that run has ended. That id names no run: read, follow or cancel the
  run through the `runId` the request returned.

Join only when the key describes the whole input. `join` is off by default because a run's input
often carries more than its key:

```ts
export const sendReminder = defineWorkflow("send-reminder")
  .input({ customer: ref(Customer), invoice: ref(Invoice) })
  .concurrency({ key: ({ input }) => input.customer.primaryId })
  .then(sendReminderEmail)
```

One reminder at a time per customer is right here. Joining would drop the reminder for the second
invoice: its request would return the run for the first one.

## Limits

- The key is a non-empty string of at most 512 characters, such as an id. A key function that
  throws, or returns anything else, fails the request.
- Runs requested before a deploy added `.concurrency()` have no key: they don't wait, and nothing
  waits for them. A deploy that changes `limit` applies to runs that have not started.
- A run waits behind the others for as long as they take, a review open for a week included.
- Run ids are per project. A workflow with `join` and one without that are asked for the same
  explicit run id can both answer it: give each workflow its own ids, such as `classify:<thread>`.
- During a rolling deploy, workers of the version before `.concurrency()` don't hold runs back:
  the limit holds once every worker runs the new version.
