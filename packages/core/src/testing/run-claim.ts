import type {
  ClaimNextRunInput,
  ClaimNextWorkflowRunInput,
  HandBackRunInput,
  RunExecution,
  TakenRun,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "../storage"
import type { HeldRun } from "../workers/run-claim-worker"

/** What a fixture reads of a run a claim took. */
interface ClaimedTestRun {
  readonly id: string
  readonly execution?: RunExecution
}

/**
 * The run-store calls a worker makes: every fixture here starts runs through them. A workflow
 * store's claim also names the workflows the worker defines (`definitionHashes`).
 */
export interface TestRunClaims<TRun, TClaim extends ClaimNextRunInput = ClaimNextRunInput> {
  claimNext(input: TClaim): Promise<TakenRun<TRun> | null>
  handBack(input: HandBackRunInput): Promise<boolean>
}

/** An execution that holds a run for as long as a fixture needs it. */
export function testRunExecution(runId: string, token = `test_token:${runId}`): RunExecution {
  return { token, leaseExpiresAt: new Date(Date.now() + 60_000) }
}

/**
 * Claim a run the way a worker does: the next run `claimNext` takes must be this one. Claims take
 * the oldest ready run first, and runs queued in the same millisecond by id, so a test claims its
 * runs in that order or queues them at times of its own.
 */
export async function claimTestRun<
  TRun extends ClaimedTestRun,
  TClaim extends ClaimNextRunInput = ClaimNextRunInput,
>(
  runs: Pick<TestRunClaims<TRun, TClaim>, "claimNext">,
  input: TClaim & { readonly id: string }
): Promise<HeldRun<TRun>> {
  const taken = await runs.claimNext(input)
  if (!taken) {
    throw new Error(`[SixbTest] No run was ready to claim; expected '${input.id}'.`)
  }
  if (taken.run.id !== input.id) {
    throw new Error(
      `[SixbTest] The next run a worker claims is '${taken.run.id}', not '${input.id}': ` +
        "claims take the oldest ready run first, then the lowest id."
    )
  }

  const { execution } = taken.run
  if (!execution) throw new Error(`[SixbTest] Run '${input.id}' was claimed with no execution.`)
  return { ...taken, execution }
}

/**
 * Move a queued run to running without a worker: claim it, then hand it back at once with its
 * attempt spent. It stays running, held by nobody, so a fixture can finish it with no token, and
 * out of every claim's way for a day, so the next run a test claims is the next one it queued.
 */
export async function startTestRun<
  TRun extends ClaimedTestRun,
  TClaim extends ClaimNextRunInput = ClaimNextRunInput,
>(
  runs: TestRunClaims<TRun, TClaim> & {
    getById(params: { projectId: string; id: string }): Promise<TRun | null>
  },
  input: TClaim & { readonly id: string }
): Promise<TRun> {
  const { execution } = await claimTestRun(runs, input)
  await runs.handBack({
    projectId: input.projectId,
    id: input.id,
    executionToken: execution.token,
    spentAttempt: true,
    retryAfterMs: 24 * 60 * 60_000,
  })

  const run = await runs.getById({ projectId: input.projectId, id: input.id })
  if (!run) throw new Error(`[SixbTest] Run '${input.id}' was not found.`)
  return run
}

/** What a fixture's claim records on a workflow run that ran on no shape yet. */
const TEST_DEFINITION_HASH = "test-definition"

type TestWorkflowRunClaimInput = Omit<ClaimNextWorkflowRunInput, "definitionHashes"> & {
  readonly id: string
  /** The workflows the claiming worker defines: by default the run's, at the shape it ran on. */
  readonly definitionHashes?: ReadonlyMap<string, string>
}

/** {@link claimTestRun} for a workflow run, as a worker that defines its workflow claims it. */
export async function claimTestWorkflowRun(
  runs: Pick<WorkflowRunStorage, "claimNext" | "getById">,
  input: TestWorkflowRunClaimInput
): Promise<HeldRun<WorkflowRunRecord>> {
  return claimTestRun(runs, { ...input, definitionHashes: await claimingWorker(runs, input) })
}

/** {@link startTestRun} for a workflow run, as a worker that defines its workflow claims it. */
export async function startTestWorkflowRun(
  runs: Pick<WorkflowRunStorage, "claimNext" | "handBack" | "getById">,
  input: TestWorkflowRunClaimInput
): Promise<WorkflowRunRecord> {
  return startTestRun(runs, { ...input, definitionHashes: await claimingWorker(runs, input) })
}

async function claimingWorker(
  runs: Pick<WorkflowRunStorage, "getById">,
  input: TestWorkflowRunClaimInput
): Promise<ReadonlyMap<string, string>> {
  if (input.definitionHashes) return input.definitionHashes

  const run = await runs.getById({ projectId: input.projectId, id: input.id })
  if (!run) throw new Error(`[SixbTest] Workflow run '${input.id}' was not found.`)
  return new Map([[run.workflowId, run.definitionHash ?? TEST_DEFINITION_HASH]])
}
