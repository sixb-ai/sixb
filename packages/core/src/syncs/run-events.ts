import type { EventDraft } from "../events/types"
import type { SyncRunRecord } from "../storage/sync-runs"

/**
 * Keyed by the start, because it is said by whoever first executes the run, not by the claim that
 * starts it: a worker that dies in between leaves it to the next one, which says the same.
 */
export function syncRunStartedEvent(run: SyncRunRecord): EventDraft {
  if (!run.startedAt) throw new Error(`[Sixb] Sync run '${run.id}' started without a start time.`)
  const startedAt = run.startedAt.toISOString()

  return {
    type: "sync.run.started",
    idempotencyKey: `sync.run.started:${run.id}:${startedAt}`,
    payload: { ...runPayload(run), startedAt },
  }
}

export function syncRunFinishedEvent(run: SyncRunRecord): EventDraft {
  if (run.status === "queued" || run.status === "running") {
    throw new Error(`[Sixb] Sync run '${run.id}' is ${run.status}, so it has not finished.`)
  }

  return {
    type: "sync.run.finished",
    payload: {
      ...runPayload(run),
      status: run.status,
      datasetId: run.datasetId,
      ...(run.output ? { versionId: run.output.versionId } : {}),
      ...(run.error ? { error: run.error } : {}),
    },
  }
}

function runPayload(run: SyncRunRecord) {
  return {
    syncId: run.syncId,
    runId: run.id,
    ...(run.connectionId === undefined ? {} : { connectionId: run.connectionId }),
  }
}
