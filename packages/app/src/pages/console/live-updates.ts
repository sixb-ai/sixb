import { events, useInvalidateOnEvent } from "@sixb/client/hooks"

// Query keys follow the generated client's shape, `[{ _id, path? }]`; a partial key refreshes every
// query that matches it, the paged run list's included.
const key = (id: string, path?: Record<string, unknown>): readonly unknown[] =>
  path ? [{ _id: id, path }] : [{ _id: id }]

/** Refreshes a workflow run, and the run lists, as its events and its children's arrive. */
export function useWorkflowRunLiveUpdates(runId: string) {
  useInvalidateOnEvent(
    events.workflows().run(runId),
    (event) => [
      key("listWorkflowRuns"),
      key("getWorkflowAgentNodeExecution"),
      key("getWorkflowRun", { runId: event.payload.runId }),
    ],
    { debounceMs: 100 }
  )

  // A child's start and end move its parent's counts, which its own events, scoped by the child's
  // run id, don't reach: they name the parent. Batched, so a `.forEach()` of thousands refreshes
  // the page a few times a second at most.
  useInvalidateOnEvent(
    events.workflows(),
    (event) =>
      (event.type === "workflow.run.started" || event.type === "workflow.run.finished") &&
      event.payload.parentRunId === runId
        ? [key("getWorkflowRun", { runId }), key("listWorkflowRuns")]
        : [],
    { debounceMs: 400 }
  )
}
