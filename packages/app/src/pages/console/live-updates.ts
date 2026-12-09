import { events, useInvalidateOnEvent } from "@sixb/client/hooks"

// Query keys follow the generated client's shape, `[{ _id, path? }]`; a partial key refreshes every
// query that matches it, the paged run list's included.
const key = (id: string, path?: Record<string, unknown>): readonly unknown[] =>
  path ? [{ _id: id, path }] : [{ _id: id }]

/**
 * What a child's event refreshes on its parent's page: its counts and its sentence, such as "Its
 * classify run is retrying a step that failed." A child's own events are scoped by its run id;
 * those it emits as a run, from its start to its end, name the parent.
 */
export function childEventKeys(
  event: { readonly payload: object },
  runId: string
): readonly (readonly unknown[])[] {
  return "parentRunId" in event.payload && event.payload.parentRunId === runId
    ? [key("getWorkflowRun", { runId }), key("listWorkflowRuns")]
    : []
}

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

  // Batched, so a `.forEach()` of thousands refreshes the page a few times a second at most.
  useInvalidateOnEvent(events.workflows(), (event) => childEventKeys(event, runId), {
    debounceMs: 400,
  })
}
