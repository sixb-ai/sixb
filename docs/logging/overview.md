# Logging

Use handler logs to understand what your project did during a run. Sixb attaches the run and step context automatically, so you can inspect the output in your app.

## Write a log

Handlers receive a `logger`. Add a message and structured fields where they help explain an operation:

```ts
// actions/mark-paid.ts
import { defineAction } from "@sixb/core"
import { Invoice } from "../ontology/invoice"

export const markPaid = defineAction("markPaid")
  .on(Invoice)
  .params({})
  .edits(({ subject, objects, logger }) => {
    logger.info("Marking invoice paid", { invoiceId: subject.primaryId })
    objects(Invoice).byId(subject.primaryId).update({ status: "paid" })
  })
```

| Method | Use for |
| --- | --- |
| `logger.debug(message, fields?)` | Extra detail while diagnosing a problem. |
| `logger.info(message, fields?)` | Normal progress. |
| `logger.warn(message, fields?)` | A recoverable problem. |
| `logger.error(errorOrMessage, fields?)` | A failure, optionally including an `Error`. |
| `logger.child(fields)` | Reuse fields across several messages. |

Keep fields JSON-serializable and avoid logging credentials. Let failures propagate so Sixb can record the failed run: it also writes the error, with its stack, as the last line of that run's logs. Credentials and URLs in it are replaced with `[REDACTED]`.

## View logs

Open **Console › Logs** from your app's user menu to follow logs live, search them, and go to a time of the last 24 hours. Workflow and action run pages include their own logs. Reading logs requires `can.observe(project.logs)` in a [role](../auth/authorization.md).

Capture is enabled at `info` level by default. Logs are kept in your project's [storage](../infrastructure/overview.md): the last 30 days, up to 100,000 lines and 256 MB. Change these limits with `retention` under `observability.logs`, or use an external output provider to keep them elsewhere.

To read logs in your own interface, use the [Client SDK](../client/overview.md#read-run-logs).

## Configure output

Add an output provider to also send handler logs to your process output. Install `@sixb/logger-pino`, then add it to `sixb.config.ts`:

```ts
import { PinoLogger } from "@sixb/logger-pino"

const logger = new PinoLogger({ level: "info" })
```

Pass `logger` to `createSixb()`. See the [Pino provider README](https://github.com/sixb-ai/sixb/tree/main/loggers/pino#readme) for output options.

Capture settings are independent of the output provider. For example, pass this as `observability` to capture debug logs and redact a field:

```ts
const observability = {
  logs: {
    level: "debug" as const,
    redact: { paths: ["accessToken"] },
  },
}
```

Other capture options include `enabled`, `maxLinesPerExecution`, and `retention`. Field redaction here applies to captured logs; configure the output provider's redaction separately.

## Report failures

Add `onError` to `sixb.config.ts` to report failures to your monitoring service:

```ts
import type { SixbErrorHandler } from "@sixb/core"
import { reportError } from "./lib/monitoring"

const onError: SixbErrorHandler = (error, context) => {
  reportError(error, {
    projectId: context.projectId,
    type: context.type,
    code: context.failure.code,
    notificationId: context.notificationId,
  })
}
```

Pass `onError` to `createSixb()`. `reportError` is your monitoring integration. Providing the callback replaces Sixb's default failure output to `console.error`.

| Notification | Meaning |
| --- | --- |
| `run.failed` | A run failed. `runKind` and `run.runId` identify it. |
| `action.phase.failed` | Post-commit action effects failed; the data changes remain committed. |
| `event.delivery.failed` | Event delivery failed. |
| `vector.indexing.failed` | Automatic vector indexing failed. Objects embedded in one call report once: the context names the first object, its profile, and `count`, how many failed. |
| `agent.turn_indexing.failed` | A conversation could not be indexed for search, in a way retrying cannot fix, such as an embedding model that returns another number of dimensions than it declares. `threadId` names it. It is tried again once a message is added or the embedding model changes. |
| `maintenance.pass.failed` | A background pass of the orchestrator failed. It runs again on its own; alert on `consecutiveFailures`. |
| `orchestrator.dispatch.failed` | A scheduled or event-triggered run could not be dispatched. `dropped: true`: this event can never start it, often a mapper that throws, and the trigger is gone. `dropped: false`: it has failed for five minutes and keeps retrying. `target` names the run. |
| `orchestrator.events.missed` | The events log discarded events before the orchestrator read them for `target`, so the runs they would have started did not start. An orchestrator stopped for more than two days causes it, or one more than 2 GB of events behind. One report per target and gap: the next comes after the target has caught up and fallen behind again. |
| `lake.retention.failed` | One automatic lake cleanup failed. The next one, `cleanupEvery` later, tries again. |
| `branch.failed` | Production's data could not be copied for a git branch, which `branch` names. The copy stays failed until someone asks for it again. |
| `dataset.ingest.flush.failed` | Changes `ingest` stored wait: writing them to the dataset failed five times in a row, or nothing wrote them for 10 minutes. They stay stored, and writing goes on trying. |
| `dataset.ingest.rejected` | One `ingest` call's changes were refused when written to the dataset. The context names the call (`deliveryId`, `executionId`), how many changes it held, the refused change's key and sequence, and why. `sixb lake rejected` prints the whole call for a week. |
| `artifact.live_write.failed` | Changes made to a canvas live were never saved: the server stopped first, or nobody left could save them. `artifactId` names the canvas. |

Notifications may be repeated, and a process crash can prevent delivery. Use `notificationId` to deduplicate alerts. The callback does not change the operation's outcome.

See [Errors](../errors/overview.md) for failure fields and stable error codes.
