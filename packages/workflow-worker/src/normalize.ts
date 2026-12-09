import type { WorkflowRunStatus } from "@sixb/core/storage"

export function createAbortError(): Error {
  const error = new Error("Workflow worker aborted.")
  error.name = "AbortError"
  return error
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw createAbortError()
  }
}

/**
 * Only the worker's own signal cancels: an `AbortError` a step throws, from a timeout of its own on
 * a `fetch` for one, is the step failing.
 */
export function statusForFailure(
  signal: AbortSignal
): Extract<WorkflowRunStatus, "failed" | "cancelled"> {
  return signal.aborted ? "cancelled" : "failed"
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
