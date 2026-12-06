import type { ClaimRunInput, RunClaim, RunExecution } from "../storage"
import type { HeldRun } from "../workers/run-claim-worker"

/** A store's claim: a workflow run's may also say its workflow is `unknown` to the claimer. */
type TestRunClaim<TRun> = RunClaim<TRun> | { readonly outcome: "unknown"; readonly run: TRun }

/** An execution that holds a run for as long as a fixture needs it. */
export function testRunExecution(runId: string, token = `test_token:${runId}`): RunExecution {
  return { token, queueLeaseExpiresAt: new Date(Date.now() + 60_000) }
}

/** Claim a run the way a worker's delivery does, and hold it. */
export async function claimTestRun<TRun>(
  runs: { startOrReclaim(input: ClaimRunInput): Promise<TestRunClaim<TRun>> },
  input: { readonly projectId: string; readonly id: string; readonly token?: string }
): Promise<HeldRun<TRun>> {
  const execution = testRunExecution(input.id, input.token)
  const claim = await runs.startOrReclaim({
    projectId: input.projectId,
    id: input.id,
    execution,
  })

  if (claim.outcome !== "started" && claim.outcome !== "resumed") {
    throw new Error(`[Test] Run '${input.id}' could not be claimed: it is ${claim.outcome}.`)
  }

  return { ...claim, execution }
}

/**
 * Move a queued run to running without a worker. With no `execution`, the run is held by one whose
 * lease has already ended, so that a fixture can finish it without playing the execution that held
 * it. That lease ends on this process's clock, the one a write with no token is judged by.
 */
export async function startTestRun<TRun>(
  runs: { startOrReclaim(input: ClaimRunInput): Promise<TestRunClaim<TRun>> },
  input: {
    readonly projectId: string
    readonly id: string
    readonly startedAt?: Date
    readonly execution?: RunExecution
  }
): Promise<TRun> {
  const claim = await runs.startOrReclaim({
    projectId: input.projectId,
    id: input.id,
    execution: input.execution ?? {
      token: `test_token:${input.id}`,
      queueLeaseExpiresAt: new Date(Date.now() - 1),
    },
    claimedAt: input.startedAt,
  })

  if (claim.outcome !== "started") {
    throw new Error(`[Test] Run '${input.id}' could not start: it is ${claim.outcome}.`)
  }

  return claim.run
}
