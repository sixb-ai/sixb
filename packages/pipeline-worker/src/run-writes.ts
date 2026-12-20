import type { EventDraft } from "@sixb/core"
import { writeWithEvents } from "@sixb/core/internal/events"
import type { PipelineRunStorage } from "@sixb/core/storage"
import type { PipelineJob, PipelineWorkerContext } from "./types"

/** Writes a run or a step, and logs what tells of it: the two go together or not. */
export function writeRun<T>(
  runtime: PipelineWorkerContext,
  job: Pick<PipelineJob, "correlationId">,
  write: (runs: PipelineRunStorage) => Promise<T>,
  events: (written: T) => readonly EventDraft[]
): Promise<T> {
  return writeWithEvents(
    { projectId: runtime.id, storage: runtime.storage, correlationId: job.correlationId },
    (tx) => {
      if (!tx.pipelineRuns) {
        throw new Error("[SixbPipelineWorker] Pipeline run storage is not configured.")
      }
      return write(tx.pipelineRuns)
    },
    events
  )
}
