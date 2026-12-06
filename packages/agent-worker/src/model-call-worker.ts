import {
  isPermanentAiUsageRecoveryError,
  recordRecoveredAiModelCall,
  runScheduledVideoCheck,
} from "@sixb/core/internal/model-execution"
import { QueueWorker, type QueueWorkerFailureDecision } from "@sixb/core/internal/workers"
import type { AgentQueueJob, ClaimedQueueJob } from "@sixb/core/queues"
import { AGENT_RUN_FAILURE_CODES } from "@sixb/core/storage"
import { MAX_VIDEO_CHECK_ATTEMPTS } from "./delivery-policy"
import type { AgentWorkerHost } from "./types"

/** How many model-call jobs one agent worker runs at once, beside its turns. */
export const MODEL_CALL_CONCURRENCY = 2

const INITIAL_BACKOFF_MS = 5_000
const MAX_BACKOFF_MS = 5 * 60_000

/**
 * The `agents` lane: what a model call leaves to do after its request, a usage record storage
 * refused or a generation the provider is still making. The agent worker starts and stops it with
 * its own, and claims its turns and workflow agent nodes from their tables.
 */
export class ModelCallWorker extends QueueWorker<AgentQueueJob, typeof AGENT_RUN_FAILURE_CODES> {
  private readonly host: AgentWorkerHost

  constructor(host: AgentWorkerHost) {
    super({
      projectId: host.id,
      queue: host.queues.agents,
      failureCodes: AGENT_RUN_FAILURE_CODES,
      workerId: `model-calls-${host.id}`,
      claimLimit: MODEL_CALL_CONCURRENCY,
    })

    this.host = host
  }

  protected async execute(
    claimed: ClaimedQueueJob<AgentQueueJob>,
    signal: AbortSignal
  ): Promise<void> {
    const { job } = claimed
    if (job.type === "agent.ai-usage.record.requested") {
      await recordRecoveredAiModelCall(this.host.storage, job)
      return
    }

    await runScheduledVideoCheck(
      {
        projectId: this.host.id,
        storage: this.host.storage,
        queues: this.host.queues,
        catalog: this.host.definitions.models,
        blobs: this.host.blobStorage,
      },
      job.payload.callId,
      signal
    )
  }

  /**
   * A provider or storage that could not answer: look again later. Past its ceiling, a check
   * settles the generation whatever the provider says: a check still failing well past it gives up.
   */
  protected override onExecutionError(
    claimed: ClaimedQueueJob<AgentQueueJob>,
    error: unknown
  ): QueueWorkerFailureDecision {
    const { job } = claimed
    if (job.type === "agent.model-call.check.requested") {
      if (job.attempt >= MAX_VIDEO_CHECK_ATTEMPTS) return { kind: "fail" }
      return { kind: "retry", availableAt: backoff(job.attempt) }
    }

    return isPermanentAiUsageRecoveryError(error)
      ? { kind: "fail" }
      : { kind: "retry", availableAt: backoff(job.attempt) }
  }

  protected override onAbortError(
    claimed: ClaimedQueueJob<AgentQueueJob>
  ): QueueWorkerFailureDecision {
    return { kind: "retry", availableAt: backoff(claimed.job.attempt) }
  }
}

function backoff(attempt: number): string {
  const exponent = Math.max(0, Math.min(attempt - 1, 10))
  const ms = Math.min(INITIAL_BACKOFF_MS * 2 ** exponent, MAX_BACKOFF_MS)
  return new Date(Date.now() + ms).toISOString()
}
