/**
 * A question a child asked: the id of its mail and what it asks. A child paused on it keeps both in
 * its thread, the questions as its `ask` call's input and the id in that call's output.
 */
export interface QuestionRef {
  readonly id: string
  readonly text: string
}

/** A question a child of the turn asked. */
export interface ChildQuestion extends QuestionRef {
  /** The child that asked it, waiting for the answer. */
  readonly runId: string
}
