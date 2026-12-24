import { type BackgroundRoleOptions, runBackgroundRole } from "../lib/background-role"
import { startWorker } from "../lib/start-worker"
import { resolveWorkerConcurrency } from "../lib/worker-concurrency"
import { assertWorkersCanStart, resolveWorkerTypes } from "../lib/worker-registry"
import { withWorkerSlots } from "../lib/worker-slots"
import { workerItems } from "../ui"

export interface WorkerOptions extends BackgroundRoleOptions {
  readonly concurrency?: readonly string[]
}

/** Runs all of the project's background work in one process, except agents (`agents.ts`). */
export async function runWorker(options: WorkerOptions = {}): Promise<void> {
  const configured = resolveWorkerConcurrency(options.concurrency)

  await runBackgroundRole("worker", options, (sixb) => {
    const { publicOrigin } = options
    const types = resolveWorkerTypes(sixb)
    assertWorkersCanStart(sixb, types, { publicOrigin })

    return async () => {
      const worker = await startWorker(sixb, {
        types,
        publicOrigin,
        concurrency: withWorkerSlots(configured, sixb),
      })

      return {
        work: worker,
        items: workerItems(worker.running),
        warnings:
          types.length > 0 ? [] : ["This project has no background work, so the worker is idle."],
      }
    }
  })
}
