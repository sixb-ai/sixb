import type { CancelRunResult } from "@sixb/core/storage"

/**
 * Answers a request to cancel a run. Cancelling one that is already cancelled changes nothing and
 * is no error, while a run that ended another way, or that is saving its rows, is left as it is.
 */
export function cancelRunResponse<TRun extends { readonly status: string }, TBody>(
  set: { status?: number | string },
  name: "Sync" | "Pipeline" | "Projection",
  result: CancelRunResult<TRun> | null,
  serialize: (run: TRun) => TBody
): TBody | { error: string } {
  if (!result) {
    set.status = 404
    return { error: `${name} run not found` }
  }

  const { outcome, run } = result
  if (outcome === "saving") {
    set.status = 409
    return { error: `${name} run is saving its rows, so it can no longer be cancelled` }
  }
  if (run.status !== "cancelled") {
    set.status = 400
    return { error: `${name} run is already ${run.status}` }
  }
  return serialize(run)
}
