import type { LoadedSixbHost } from "./loadSixb"
import { stopQuietly } from "./role-lifecycle"
import {
  createWorker,
  type WorkerCreationOptions,
  type WorkerProcess,
  type WorkerType,
} from "./worker-registry"

export interface StartWorkerOptions extends WorkerCreationOptions {
  /** What it runs, from `resolveWorkerTypes`. */
  readonly types: readonly WorkerType[]
}

/** The project's background work, running in this process. */
export interface RunningWorker {
  readonly running: readonly { readonly type: WorkerType; readonly concurrency: number }[]
  /** Finishes the runs under way, and stops the ones `timeoutMs` leaves. */
  drain(timeoutMs: number): Promise<void>
  /** Stops the runs under way: another process, or this one started again, takes them up. */
  stop(): Promise<void>
  /** Rejects when one of its types keeps failing, which no restart inside it fixes. */
  waitForFailure(): Promise<never>
}

/**
 * Starts all of a project's background work in this process, as `sixb serve worker` and `sixb dev`
 * run it. Agents are apart (`createAgentWorker`). When one type fails to start, it stops those that
 * did and throws.
 */
export async function startWorker(
  sixb: LoadedSixbHost,
  { types, ...options }: StartWorkerOptions
): Promise<RunningWorker> {
  const workers = types.map((type) => ({ type, worker: createWorker(sixb, type, options) }))

  const each = async (end: (worker: WorkerProcess) => Promise<unknown>): Promise<void> => {
    await Promise.all(
      workers.map(({ worker }) =>
        stopQuietly(async () => {
          await end(worker)
        })
      )
    )
  }
  const stop = () => each((worker) => worker.stop())

  try {
    for (const { worker } of workers) await worker.start()
  } catch (error) {
    await stop()
    throw error
  }

  return {
    running: workers.map(({ type, worker }) => ({ type, concurrency: worker.concurrency })),
    drain: (timeoutMs) => each((worker) => worker.drain(timeoutMs)),
    stop,
    waitForFailure: () => Promise.race(workers.map(({ worker }) => failureOf(worker))),
  }
}

/** Rejects once the worker gives up. A worker that stops says nothing. */
export function failureOf(worker: Pick<WorkerProcess, "wait"> | null): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    worker?.wait().catch(reject)
  })
}
