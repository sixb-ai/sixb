import type { ActionRunFailure, ActionRunSimulation } from "../../storage"

/**
 * Whether a failed run failed the way its request asked: a branch simulated its writeback with
 * `{ fail }`. That failure is the answer the request wanted, so nobody reports it as a failure.
 */
export function isRequestedFailure(run: {
  readonly simulate?: ActionRunSimulation
  readonly error: ActionRunFailure
}): boolean {
  return run.simulate?.fail !== undefined && run.error.details.phase === "writeback"
}
