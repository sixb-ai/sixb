import { randomUUID } from "node:crypto"
import {
  AgentExecutionLostError,
  AgentRunRefusedError,
  type AgentRunSession,
  claimAgentRunChildOverHttp,
  type HttpAgentRunSessionInput,
} from "@sixb/core/internal/agents"
import { withFailureMessage } from "@sixb/core/internal/errors"
import { backoffDelay, type BackoffPolicy, waitUnlessAborted } from "@sixb/core/internal/workers"
import type { ConversationAgentRunRecord, SubagentRunRecord } from "@sixb/core/storage"
import { toAgentExecutionFailure } from "./failure"
import { agentRunFailureDetails } from "./run-fate"

/**
 * How a request the project answered with an error is made again: for about 40 seconds. One whose
 * connection is lost is made again by the session itself, at each of these tries.
 */
const CLAIM_RETRY: BackoffPolicy & { readonly retries: number } = {
  retries: 8,
  initialMs: 500,
  maxMs: 8_000,
}

/**
 * Claim a child of a turn a computer runs. Nothing else starts it, and its turn waits for it, so it
 * never stays queued: it is claimed, or it ends failed with a reason the turn reads. Null then, and
 * when the turn stops first or another runner holds the child. Throws only when the project neither
 * let it start nor recorded its end: the turn must not go on waiting.
 */
export async function claimChildOverHttp(input: {
  /** The turn's own session, and what its requests carry. */
  readonly session: AgentRunSession<ConversationAgentRunRecord>
  readonly turn: HttpAgentRunSessionInput<ConversationAgentRunRecord>
  readonly run: SubagentRunRecord
  readonly leaseExpiresAt: string
  /** The turn's stop, which stops its children. */
  readonly stop: AbortSignal
  /** Hears why a child failed, once its end is recorded. */
  readonly onFailure?: (error: unknown) => void
}): Promise<AgentRunSession<SubagentRunRecord> | null> {
  const { session, turn, run, leaseExpiresAt, stop } = input
  // One name for every try: a claim that went through, whose answer was lost, is then heard.
  const claimId = randomUUID()
  const claim = () =>
    claimAgentRunChildOverHttp(turn, { childRunId: run.id, leaseExpiresAt, claimId, signal: stop })
  // Nothing to record: the turn's end stops its children.
  const turnStopped = (error: unknown) => stop.aborted || error instanceof AgentExecutionLostError

  let failure: Error
  try {
    return await tryAgain(stop, claim)
  } catch (error) {
    if (turnStopped(error)) return null
    failure = notStarted(run, error)
  }

  try {
    const recorded = toAgentExecutionFailure(failure, {
      status: "failed",
      at: new Date(),
      details: agentRunFailureDetails(run),
    })
    const ended = await tryAgain(stop, () => session.children.fail(run.id, recorded))
    if (ended.status === "failed") input.onFailure?.(failure)
  } catch (error) {
    if (!turnStopped(error)) throw error
  }
  return null
}

/** Make a request again while the project answers it with an error a later try may not meet. */
async function tryAgain<T>(stop: AbortSignal, request: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await request()
    } catch (error) {
      const settled =
        error instanceof AgentExecutionLostError || error instanceof AgentRunRefusedError
      if (settled || stop.aborted || attempt === CLAIM_RETRY.retries) throw error
    }
    await waitUnlessAborted(backoffDelay(attempt, CLAIM_RETRY), stop)
    stop.throwIfAborted()
  }
}

/** Why a child nothing could start failed, with what its turn may do about it. */
function notStarted(run: SubagentRunRecord, cause: unknown): Error {
  return withFailureMessage(
    new Error(`[SixbAgent] Subagent run '${run.id}' could not be started.`, { cause }),
    "The subagent could not start, so it did nothing. Spawn it again with a new key if its answer is still needed."
  )
}
