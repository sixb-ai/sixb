import {
  AgentExecutionLostError,
  type AgentRunSession,
  AgentTurnInterruptedError,
} from "@sixb/core/internal/agents"
import type {
  AgentRunDiagnostic,
  AgentRunRecord,
  AppendAgentMessageInput,
} from "@sixb/core/storage"
import { type AgentRunFailure, toAgentExecutionFailure } from "./failure"

/**
 * End a run that failed or stopped, with what it did kept in the same transaction. Returns
 * nothing when the run is no longer this session's; throws {@link AgentFinalizationError} when
 * storage stays unavailable, so the job is redelivered rather than acknowledged.
 */
export async function recordFate(
  session: AgentRunSession,
  status: "failed" | "cancelled",
  error: unknown,
  messages?: readonly AppendAgentMessageInput[],
  diagnostics: readonly AgentRunDiagnostic[] = []
): Promise<{ readonly run: AgentRunRecord; readonly failure: AgentRunFailure } | undefined> {
  const { run } = session
  const completedAt = new Date()
  const failure = toAgentExecutionFailure(error, {
    status,
    at: completedAt,
    details: agentRunFailureDetails(run),
  })
  try {
    const finalized = await session.finish(
      {
        status,
        error: failure,
        completedAt,
        ...(diagnostics.length === 0 ? {} : { diagnostics }),
        ...(error instanceof AgentTurnInterruptedError
          ? { finishReason: "interrupted" as const }
          : {}),
      },
      messages
    )
    return { run: finalized, failure }
  } catch (finishError) {
    if (finishError instanceof AgentExecutionLostError) return undefined
    throw finishError
  }
}

/**
 * Keeps a run's work with its session as it goes, for whoever ends the run should this runner
 * disappear. Never waited for: one save at a time, the latest work next, and a failed one is made
 * up for by the next.
 */
export function workKeeper(
  session: AgentRunSession
): (work: readonly AppendAgentMessageInput[]) => void {
  let next: readonly AppendAgentMessageInput[] | undefined
  let saving = false
  const save = async () => {
    saving = true
    while (next) {
      const work = next
      next = undefined
      try {
        await session.saveWork(work)
      } catch (error) {
        // It ended, stopped or went to another runner: its work is no longer this one's to keep.
        if (error instanceof AgentExecutionLostError || session.cancelled.aborted) continue
        console.warn(`[SixbAgent] Agent run '${session.run.id}' could not save its work.`, error)
      }
    }
    saving = false
  }
  return (work) => {
    next = work
    if (!saving) void save()
  }
}

/** What a run's failure names: its run, and its thread or its parent. */
export function agentRunFailureDetails(run: AgentRunRecord): Readonly<Record<string, string>> {
  return run.kind === "conversation"
    ? { runId: run.id, threadId: run.threadId }
    : { parentRunId: run.parentRunId, runId: run.id }
}
