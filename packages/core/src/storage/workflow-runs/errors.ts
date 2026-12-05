/**
 * Base error for workflow-run storage operations.
 */
export class WorkflowRunError extends Error {
  readonly name = "WorkflowRunError"
}

/**
 * `children.queue` was asked to replace children that are in progress again: a retry of each alone
 * took it up after the node read it as ended. Nothing of the batch was written. The node keeps
 * those children, as their retry made them, and queues the batch again without their replacements.
 */
export class WorkflowReplacedChildRetriedError extends WorkflowRunError {
  /** The children the batch named to replace that are in progress again. */
  readonly runIds: readonly string[]

  constructor(input: { readonly parentNodeRunId: string; readonly runIds: readonly string[] }) {
    super(
      `[Sixb] Workflow node run '${input.parentNodeRunId}' can't replace ${input.runIds.map((id) => `'${id}'`).join(", ")}: a retry of its own took it up again.`
    )
    this.runIds = input.runIds
  }
}
