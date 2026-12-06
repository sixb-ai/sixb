import { AgentTurnIndexingDeferred, getAgentTurnIndexing } from "@sixb/core/internal/agents"
import { runScheduledVideoCheck } from "@sixb/core/internal/model-execution"
import {
  type Job,
  type JobHandlers,
  type JobWorkerConfig,
  jobHandlers,
  putJobAgain,
} from "@sixb/core/internal/workers"
import { MAX_VIDEO_CHECK_ATTEMPTS } from "./delivery-policy"
import type { AgentWorkerHost } from "./types"

/** Before indexing a conversation again after storage failed to record why it stopped. */
const INDEX_RETRY_MS = 60_000

/** A video check that could not ask waits five seconds, doubling up to five minutes. */
const CHECK_INITIAL_BACKOFF_MS = 5_000
const CHECK_MAX_BACKOFF_MS = 5 * 60_000

export type AgentJobHost = Pick<
  AgentWorkerHost,
  "id" | "storage" | "queues" | "definitions" | "blobStorage"
>

/**
 * The jobs an agent's work leaves that need no sandbox and no API, which the orchestrator runs:
 * checking on a video generation until it settles, and keeping each conversation's turn vectors
 * current. Only the kinds this project can ask for.
 */
export function agentJobHandlers(host: AgentJobHost): JobWorkerConfig["kinds"] {
  const handlers: JobHandlers = {
    ...(host.definitions.models?.video
      ? { "agent.model-call.check": { run: videoCheck(host) } }
      : {}),
    ...(host.definitions.models?.embedding && host.storage.agents?.turnVectors
      ? { "agent.thread.index": { run: threadIndex(host) } }
      : {}),
  }

  return jobHandlers(handlers)
}

/**
 * Looks at a generation once; one still pending asks for the next look itself. A provider or
 * storage that could not answer is asked again later: past its ceiling, the check gives up.
 */
function videoCheck(host: AgentJobHost) {
  return async (job: Job<"agent.model-call.check">, signal: AbortSignal) => {
    const { callId, failures = 0 } = job.payload

    try {
      await runScheduledVideoCheck(
        {
          projectId: host.id,
          storage: host.storage,
          queues: host.queues,
          catalog: host.definitions.models,
          blobs: host.blobStorage,
        },
        callId,
        signal
      )
    } catch (error) {
      if (signal.aborted) throw error

      const failed = failures + 1
      if (failed >= MAX_VIDEO_CHECK_ATTEMPTS) {
        console.error(
          `[SixbAgentWorker] Gave up checking on generation '${callId}' after ${failed} failed looks.`,
          error
        )
        return
      }

      const delayMs = Math.min(CHECK_INITIAL_BACKOFF_MS * 2 ** (failed - 1), CHECK_MAX_BACKOFF_MS)
      await putJobAgain(host.storage.jobs, job, {
        payload: { callId, failures: failed },
        delayMs,
      })
    }
  }
}

/** Indexes what changed in a thread. The thread records how long it waits, which the job keeps. */
function threadIndex(host: AgentJobHost) {
  return async (job: Job<"agent.thread.index">, signal: AbortSignal) => {
    const indexing = getAgentTurnIndexing(host)
    if (!indexing) return

    const { threadId } = job.payload
    try {
      await indexing.index(threadId, job.attempt, signal)
    } catch (error) {
      if (signal.aborted) throw error

      const deferred = error instanceof AgentTurnIndexingDeferred
      const cause = deferred ? error.cause : error
      if (cause !== undefined) {
        console.warn(
          `[SixbAgentWorker] Could not index Agent thread '${threadId}'; retrying later.`,
          cause
        )
      }

      const delayMs = deferred ? Date.parse(error.availableAt) - Date.now() : INDEX_RETRY_MS
      await putJobAgain(host.storage.jobs, job, { delayMs })
    }
  }
}
