export class WorkflowDefinitionError extends Error {
  readonly name = "WorkflowDefinitionError"
}

export class WorkflowValidationError extends Error {
  readonly name = "WorkflowValidationError"
  override readonly cause?: unknown

  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message)
    this.cause = options?.cause
  }
}

/** Why a run can't be retried: {@link WorkflowRunRetryError}'s `reason`. */
export type WorkflowRunRetryRefusal =
  /** Only a failed run is retried. */
  | "not_failed"
  /** A deploy removed its workflow. */
  | "workflow_removed"
  /** A node it ran has moved, changed kind, id or key since. */
  | "workflow_changed"
  /** It failed at an AI step, which a retry doesn't restart yet. */
  | "agent_step"
  /** A child a retry of its parent replaced with another run. */
  | "replaced"
  /** A child whose parent no longer waits for it: the parent is the one to retry. */
  | "parent_ended"
  /**
   * A child whose parent's node is between two of its reads of its children, starting or ending
   * them: a retry then would be missed by the node. It is a moment.
   */
  | "parent_busy"
  /** The runs it started are still being stopped. */
  | "children_active"

/** `sixb.workflows.runs.retry()` refused: `reason` says why, the message what to do instead. */
export class WorkflowRunRetryError extends Error {
  readonly name = "WorkflowRunRetryError"

  constructor(
    readonly reason: WorkflowRunRetryRefusal,
    message: string
  ) {
    super(message)
  }
}

/**
 * Thrown from a step to decide whether another attempt can help. `retryable: false` ends the
 * step's retries at once, `retryable: true` retries it whatever its cause, and without
 * `retryable` the step's policy treats it like any other error.
 */
export class WorkflowStepError extends Error {
  readonly name = "WorkflowStepError"
  readonly retryable?: boolean
  override readonly cause?: unknown

  constructor(
    message: string,
    options?: { readonly retryable?: boolean; readonly cause?: unknown }
  ) {
    super(message)

    if (options?.retryable !== undefined && typeof options.retryable !== "boolean") {
      throw new TypeError("[Sixb] WorkflowStepError retryable must be true or false.")
    }

    if (options?.retryable !== undefined) this.retryable = options.retryable
    if (options?.cause !== undefined) this.cause = options.cause
  }
}
