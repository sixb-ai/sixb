export class ProjectionValidationError extends Error {
  readonly name = "ProjectionValidationError"
}

/** `sixb.projections.runs.retry()` refused: the message says why, and what to do instead. */
export class ProjectionRunRetryError extends Error {
  readonly name = "ProjectionRunRetryError"
}
