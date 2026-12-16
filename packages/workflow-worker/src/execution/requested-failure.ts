import { isRequestedFailure } from "@sixb/core/internal/actions"
import type { WorkflowRunRecord } from "@sixb/core/storage"
import { isRecord } from "../normalize"
import type { WorkflowWorkerContext } from "../types"

/**
 * A run that fails only because its request asked a writeback to fail (`simulate: { fail }` on a
 * branch) failed the way it was asked to. Its node marks the error it throws, and the worker
 * reports nothing to `onError` for a run that ends with a marked one: no different from the action
 * run itself, which `onError` never hears about either.
 */
const requested = new WeakSet<object>()

export function markRequestedFailure<T extends Error>(error: T): T {
  requested.add(error)
  return error
}

export function isRequestedRunFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && requested.has(error)
}

/** How deep in nested child workflows a failure is followed before it is reported anyway. */
const MAX_DEPTH = 16
const PAGE = 500

/**
 * Whether every child of a node that did not succeed failed only by request: through a requested
 * writeback failure, its own or one in a child of its own. A cancelled child was not asked for.
 */
export async function childrenFailedByRequest(
  runtime: WorkflowWorkerContext,
  parentNodeRunId: string,
  depth = 0
): Promise<boolean> {
  if (depth >= MAX_DEPTH) return false

  let any = false
  for (let offset = 0; ; offset += PAGE) {
    const page = await runtime.workflowRuns.list({
      projectId: runtime.projectId,
      parentNodeRunId,
      statuses: ["failed", "cancelled"],
      order: "asc",
      limit: PAGE,
      offset,
    })

    for (const child of page.runs) {
      if (!(await failedByRequest(runtime, child, depth))) return false
      any = true
    }

    if (!page.hasMore) return any
  }
}

async function failedByRequest(
  runtime: WorkflowWorkerContext,
  run: WorkflowRunRecord,
  depth: number
): Promise<boolean> {
  if (run.status !== "failed" || run.simulate === undefined || run.error === undefined) {
    return false
  }

  const { code } = run.error
  const details = isRecord(run.error.details) ? run.error.details : {}
  if (code === "workflow.node_failed" && typeof details.actionRunId === "string") {
    const action = await runtime.storage.actionRuns?.getById({
      projectId: runtime.projectId,
      id: details.actionRunId,
    })
    return action?.status === "failed" && isRequestedFailure(action)
  }
  if (code === "workflow.child_failed" && typeof details.nodeRunId === "string") {
    return childrenFailedByRequest(runtime, details.nodeRunId, depth + 1)
  }

  return false
}
