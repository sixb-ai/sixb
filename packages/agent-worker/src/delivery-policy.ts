import { AgentRequesterLeftThreadError } from "@sixb/agent"
import { AgentDefinitionError } from "@sixb/core"
import { isSixbError } from "@sixb/core/internal/errors"
import { ModelProviderError, UnsupportedModelFeatureError } from "@sixb/core/models"

/** How many times a run's preparation is tried, before any model or tool has been called. */
export const MAX_AGENT_DELIVERY_ATTEMPTS = 10

/**
 * A video check's failed looks in a row before it gives up: with its backoff, five seconds
 * doubling up to five minutes, about 70 minutes, past a generation's one-hour ceiling. A look
 * that finds the generation still pending puts the job afresh, with no failures.
 */
export const MAX_VIDEO_CHECK_ATTEMPTS = 20

export function isPermanentAgentPreparationError(error: unknown): boolean {
  if (isSixbError(error) || error instanceof ModelProviderError) return !error.retryable
  return (
    error instanceof AgentDefinitionError ||
    error instanceof UnsupportedModelFeatureError ||
    error instanceof AgentRequesterLeftThreadError
  )
}

export function shouldRetryAgentPreparation(error: unknown, attempt: number): boolean {
  return attempt < MAX_AGENT_DELIVERY_ATTEMPTS && !isPermanentAgentPreparationError(error)
}
