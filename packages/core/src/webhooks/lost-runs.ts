import { createSixbError, toSixbFailure, withFailureMessage } from "../errors/internal"
import type { Storage, WebhookRunRecord } from "../storage"
import { WEBHOOK_RUN_FAILURE_CODES, webhookRunLeaseEnd } from "../storage/webhook-runs"

/**
 * How long after its lease ended a run is given up on. Its process keeps trying to renew, so a
 * handler that outlives a storage outage or a stalled process gets its run back before this.
 */
export const LOST_WEBHOOK_RUN_AFTER_MS = 10 * 60_000

const SERVER_STOPPED = "The server stopped before it finished handling this delivery."

export interface EndLostWebhookRunsInput {
  readonly projectId: string
  readonly storage: Pick<Storage, "webhookRuns">
  readonly now: Date
  readonly limit: number
}

/**
 * Fails the deliveries whose process is gone, and says how many. A retry from the provider takes
 * its run over by itself, but many never come, and nothing else ends the run then. The failure is
 * retryable, so one that comes later still runs the handler.
 */
export async function endLostWebhookRuns({
  projectId,
  storage,
  now,
  limit,
}: EndLostWebhookRunsInput): Promise<number> {
  const runs = storage.webhookRuns
  if (!runs) return 0

  const lapsedBy = new Date(now.getTime() - LOST_WEBHOOK_RUN_AFTER_MS)
  const failures: unknown[] = []
  let ended = 0

  // One run that cannot be ended must not keep the next pass from the others.
  for (const run of await runs.listLost({ projectId, lapsedBy, limit })) {
    // When it stopped being held, so an old run does not show as a failure of today.
    const finishedAt = webhookRunLeaseEnd(run)
    const error = serverStoppedFailure(run, finishedAt)

    try {
      const failed = await runs.failLost({ projectId, id: run.id, lapsedBy, finishedAt, error })
      if (failed) ended += 1
    } catch (cause) {
      failures.push(cause)
    }
  }

  if (failures.length > 0) {
    throw new AggregateError(failures, "[Sixb] Could not end every lost Webhook run.")
  }

  return ended
}

function serverStoppedFailure(run: WebhookRunRecord, at: Date) {
  const error = createSixbError(
    "webhook.delivery_failed",
    `[Sixb] Webhook run '${run.id}' lost its server.`,
    {
      details: {
        connectorId: run.connectorId,
        webhookId: run.webhookId,
        runId: run.id,
        ...(run.idempotencyKey === undefined ? {} : { idempotencyKey: run.idempotencyKey }),
      },
    }
  )

  return toSixbFailure(withFailureMessage(error, SERVER_STOPPED), {
    allowedCodes: WEBHOOK_RUN_FAILURE_CODES,
    at,
  })
}
