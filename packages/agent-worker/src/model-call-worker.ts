import {
  isPermanentAiUsageRecoveryError,
  recordRecoveredAiModelCall,
} from "@sixb/core/internal/model-execution"
import { QueueWorker, type QueueWorkerFailureDecision } from "@sixb/core/internal/workers"
import type { AgentQueueJob, ClaimedQueueJob } from "@sixb/core/queues"
import { AGENT_RUN_FAILURE_CODES } from "@sixb/core/storage"
import type { AgentWorkerHost } from "./types"

/** How many model-call jobs one agent worker runs at once, beside its turns. */
export const MODEL_CALL_CONCURRENCY = 2

const INITIAL_BACKOFF_MS = 5_000
const MAX_BACKOFF_MS = 5 * 60_000

/**
 * The `agents` lane: a model call's usage record storage refused, recorded again. The agent worker
 * starts and stops it with its own, and claims its turns and workflow agent nodes from their
 * tables.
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

  protected async execute(claimed: ClaimedQueueJob<AgentQueueJob>): Promise<void> {
    // Video checks are `agent.model-call.check` jobs, which the orchestrator runs.
    if (claimed.job.type !== "agent.ai-usage.record.requested") return
    await recordRecoveredAiModelCall(this.host.storage, claimed.job)
  }

  protected override onExecutionError(
    claimed: ClaimedQueueJob<AgentQueueJob>,
    error: unknown
  ): QueueWorkerFailureDecision {
    return isPermanentAiUsageRecoveryError(error)
      ? { kind: "fail" }
      : { kind: "retry", availableAt: backoff(claimed.job.attempt) }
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
