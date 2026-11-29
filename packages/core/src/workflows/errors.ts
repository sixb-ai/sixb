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
