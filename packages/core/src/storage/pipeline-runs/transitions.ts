import type { FinishPipelineRunInput, PipelineRunStatus } from "./types"

/**
 * A run succeeds from `running`. One that never started can fail, or end `cancelled`, lost for
 * too long. `queue.enqueue_failed`, which earlier versions recorded on a run whose job never
 * reached its queue, stays a failure of a run that never started.
 */
export function canFinishPipelineRun(
  status: PipelineRunStatus,
  input: FinishPipelineRunInput
): boolean {
  if (input.status === "succeeded") return status === "running"
  if (input.status === "failed" && input.error.code === "queue.enqueue_failed") {
    return status === "queued"
  }

  return status === "queued" || status === "running"
}
