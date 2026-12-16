import type { SixbFailure } from "@sixb/core"
import {
  isMaterializationConflictError,
  MaterializationCancellationError,
  MaterializationValidationError,
  type ProjectionDefinition,
} from "@sixb/core"
import {
  captureSixbFailure,
  createSixbError,
  isSixbError,
  summarizeErrorMessage,
  withFailureMessage,
} from "@sixb/core/internal/errors"
import {
  MaterializationObjectNotFoundError,
  type ProjectionRunTerminalDecision,
  UniqueValueViolationError,
} from "@sixb/core/internal/materialization"
import { getOntologyMutationRuntime } from "@sixb/core/internal/runtime"
import {
  PROJECTION_RUN_FAILURE_CODES,
  type ProjectionRunFailureCode,
  type ProjectionRunRecord,
} from "@sixb/core/storage"
import { prepareIncrementalReplacement } from "./incremental-replacement"
import {
  assertProjectionJobId,
  type ValidatedProjectionJob,
  validateProjectionJob,
} from "./job-validation"
import { maySupersede, replacementStall, shouldGiveUp } from "./replacement-stall"
import { MISSING_TARGET_GRACE_MS } from "./retry-backoff"
import { mapLinkProjectionEntries } from "./run-link-projection"
import { mapObjectProjectionEntries } from "./run-object-projection"
import { runTelemetryProjection } from "./run-telemetry-projection"
import { resolveSourceReadAt } from "./source-read-time"
import type {
  ClaimedProjectionExecution,
  ProjectionJob,
  ProjectionJobResult,
  RunProjectionJobInput,
} from "./types"

/** A held run, and the job its identity describes. */
type HeldProjectionJob = RunProjectionJobInput & { readonly job: ProjectionJob }

export async function runProjectionJob(input: RunProjectionJobInput): Promise<ProjectionJobResult> {
  const signal = input.signal ?? new AbortController().signal
  const execution = input.claim
  const held: HeldProjectionJob = {
    ...input,
    job: { id: execution.run.id, ...execution.run.identity },
  }

  // Outside the try below: a supersession or a give-up that fails is retried by the next claim,
  // never turned into a failed run.
  const superseded = await supersedeStaleRun(held, execution)
  if (superseded) return { run: superseded, replayedTerminal: false }

  const givenUp = await giveUpStalledRun(held, execution)
  if (givenUp) return { run: givenUp, replayedTerminal: false }

  try {
    assertProjectionJobId(input.runtime.projectId, held.job)
    const validated = await validateProjectionJob(input.runtime, held.job)
    const completion = await materializeProjection(held, validated, execution, signal)
    const run = await finishProjection(held, execution, { ...completion, status: "succeeded" })
    return { run, replayedTerminal: false }
  } catch (error) {
    const settled = await findSettledRun(held)
    if (settled) return terminalResult(settled)

    if (isExplicitCancellation(error)) {
      const run = await finishProjection(
        held,
        execution,
        projectionFailure(held, error, "cancelled")
      )
      if (run.status === "succeeded") return { run, replayedTerminal: false }
      throw error
    }
    const permanent = await isPermanentFailure(held, execution, error)
    if (permanent && !signal.aborted) {
      const decision = projectionFailure(held, error, "failed")
      const run = await finishProjection(held, execution, decision)
      // A run whose commit landed ends `succeeded` instead (see `finishProjection`).
      if (run.status === "succeeded") return { run, replayedTerminal: false }
      input.onRunFailed?.(error, run, decision.error)
    } else if (!signal.aborted) {
      await recordAttemptFailure(held, execution, error)
    }
    // Transient errors, a lost lease, shutdown, and stale executions deliberately leave the run
    // running: the worker hands it back, or its lease lapses, and the next claim resumes it.
    throw error
  }
}

/**
 * Ends a replacement run without materializing it when a run of a later dataset version stands to
 * replace the source anyway, and this one has nothing worth finishing: it has not got anywhere yet,
 * or it is stuck (`maySupersede`). A run that is getting on finishes, however many versions arrive
 * meanwhile, and the newest of them then applies only what changed since. The materializer checks
 * again under the finish transaction, and a run whose commit landed ends `succeeded` instead.
 */
async function supersedeStaleRun(
  input: HeldProjectionJob,
  execution: ClaimedProjectionExecution
): Promise<ProjectionRunRecord | null> {
  if (input.job.protocol !== "replacement" || !maySupersede(execution.run)) return null
  const newer = await input.runtime.projectionRunsStorage.findSupersedingRun({
    projectId: input.runtime.projectId,
    id: input.job.id,
  })
  if (!newer) return null
  return finishProjection(input, execution, {
    protocol: "replacement",
    status: "superseded",
    finishedAt: new Date(input.now?.() ?? Date.now()),
  })
}

/**
 * Ends a replacement run that is stuck, instead of trying it again: nothing would end it, nothing
 * would report it, and its projection's next run would wait for it. It must have read nothing new
 * for five attempts in a row and an hour, so an outage cannot end it. Its commit, if one landed,
 * still makes it succeed. Telemetry runs keep trying: a batch waiting for the objects its readings
 * name tries again on purpose.
 */
async function giveUpStalledRun(
  input: HeldProjectionJob,
  execution: ClaimedProjectionExecution
): Promise<ProjectionRunRecord | null> {
  const { run } = execution
  const now = input.now?.() ?? Date.now()
  if (input.job.protocol !== "replacement" || !shouldGiveUp(run, now)) return null

  const { attempts, since } = replacementStall(run)
  const minutes = Math.floor((now - since.getTime()) / 60_000)
  const error = withFailureMessage(
    createSixbError(
      "projection.execution_failed",
      `[SixbProjectionWorker] Projection run '${run.id}' gave up: ${attempts} attempts in a row over ${minutes} minutes read nothing new.`,
      { details: { projectionId: input.job.projectionId, runId: run.id } }
    ),
    `It stopped making progress: ${attempts} attempts in a row over ${minutes} minutes read nothing new.`
  )
  const decision = projectionFailure(input, error, "failed")
  const ended = await finishProjection(input, execution, decision)
  if (ended.status === "failed") input.onRunFailed?.(error, ended, decision.error)
  return ended
}

async function materializeProjection(
  input: HeldProjectionJob,
  validated: ValidatedProjectionJob,
  execution: ClaimedProjectionExecution,
  signal: AbortSignal
): Promise<ProjectionSuccessfulCompletion> {
  switch (validated.kind) {
    case "telemetry":
      return runTelemetryProjection({
        runtime: input.runtime,
        projection: validated.projection,
        dataset: validated.dataset,
        version: validated.version,
        execution,
        signal,
      })
    case "object":
    case "link": {
      const incremental = await prepareIncrementalReplacement({
        runtime: input.runtime,
        projection: validated.projection,
        dataset: validated.dataset,
        execution,
        expectedRows: validated.version.rowCount,
        signal,
      })
      try {
        const entries =
          incremental?.entries ??
          (await replacementEntries(
            input,
            validated.projection,
            validated.dataset,
            execution,
            validated.version.rowCount,
            signal
          ))
        const sourceReadAt = await missingRemovalReadAt(input, validated)
        await getOntologyMutationRuntime(input.runtime).replaceProjection({
          source: { projectionId: validated.projection.id },
          datasetVersion: input.job.datasetVersion,
          execution: execution.execution,
          entries,
          ...(incremental ? { base: incremental.base } : {}),
          ...(sourceReadAt ? { sourceReadAt } : {}),
          signal,
        })
      } finally {
        await incremental?.close()
      }
      return { protocol: "replacement" }
    }
  }
}

/** Only a projection that removes what its dataset misses needs to know when it was read. */
async function missingRemovalReadAt(
  input: HeldProjectionJob,
  validated: ValidatedProjectionJob
): Promise<string | undefined> {
  if (validated.kind !== "object" || validated.projection.missing !== "remove") return undefined
  if (!input.runtime.syncRuns) return undefined

  return resolveSourceReadAt({
    projectId: input.runtime.projectId,
    version: validated.version,
    lakeStorage: input.runtime.lakeStorage,
    syncRuns: input.runtime.syncRuns,
  })
}

async function replacementEntries(
  input: HeldProjectionJob,
  projection: Exclude<ProjectionDefinition, { readonly _tag: "TelemetryProjectionDefinition" }>,
  dataset: ValidatedProjectionJob["dataset"],
  execution: ClaimedProjectionExecution,
  expectedRows: number | undefined,
  signal: AbortSignal
) {
  if (projection._tag === "ObjectProjectionDefinition") {
    return mapObjectProjectionEntries({
      runtime: input.runtime,
      projection,
      dataset,
      execution,
      expectedRows,
      signal,
    })
  }
  return mapLinkProjectionEntries({
    runtime: input.runtime,
    projection,
    dataset,
    execution,
    expectedRows,
    signal,
  })
}

/**
 * Every terminal transition goes through the materializer, including a failure found before
 * materialization began: an earlier attempt of the same run may have left a candidate, and only
 * the materializer's finish releases it in the same transaction. Returns the run as it ended: one
 * whose commit landed in an earlier attempt ends `succeeded`, whatever `decision` says.
 */
function finishProjection(
  input: HeldProjectionJob,
  execution: ClaimedProjectionExecution,
  decision: ProjectionRunTerminalDecision & { readonly finishedAt?: Date }
): Promise<ProjectionRunRecord> {
  return getOntologyMutationRuntime(input.runtime).finishProjection({
    source: { projectionId: input.job.projectionId },
    datasetVersion: input.job.datasetVersion,
    execution: execution.execution,
    ...decision,
  })
}

/**
 * Logs the failure of an attempt that will be retried and keeps it on the run, so a projection
 * that keeps failing says why while it is still running. A telemetry batch waiting for the
 * objects its readings name is not logged: it retries on purpose. Keeping it is best effort: the
 * error that caused the retry is what propagates, and the next attempt records its own failure.
 */
async function recordAttemptFailure(
  input: HeldProjectionJob,
  execution: ClaimedProjectionExecution,
  error: unknown
): Promise<void> {
  if (!(error instanceof MaterializationObjectNotFoundError)) {
    console.warn(
      `[SixbProjectionWorker] Projection run '${input.job.id}' attempt ${execution.run.attempt} failed; it will be retried.`,
      error
    )
  }

  try {
    await input.runtime.projectionRunsStorage.recordAttemptFailure({
      projectId: input.runtime.projectId,
      id: input.job.id,
      executionToken: execution.execution.executionToken,
      identity: input.job,
      error: projectionFailure(input, error, "failed").error,
    })
  } catch (writeError) {
    // Another claim took the run: the failure it records is the latest one now.
    if (isLostExecution(writeError)) return
    console.warn(
      `[SixbProjectionWorker] Projection run '${input.job.id}' could not record the failure of its attempt; it will be retried.`,
      writeError
    )
  }
}

function projectionFailure(
  input: HeldProjectionJob,
  error: unknown,
  status: "failed" | "cancelled"
): ProjectionRunTerminalDecision & {
  readonly status: "failed" | "cancelled"
  readonly finishedAt: Date
  readonly error: SixbFailure<ProjectionRunFailureCode>
} {
  const finishedAt = new Date(input.now?.() ?? Date.now())
  const failureError = status === "failed" ? translateProjectionExecutionError(input, error) : error
  return {
    protocol: input.job.protocol,
    status,
    finishedAt,
    error: captureSixbFailure(failureError, {
      allowedCodes: PROJECTION_RUN_FAILURE_CODES,
      defaultCode: status === "cancelled" ? "runtime.cancelled" : "internal.unexpected",
      details: { projectionId: input.job.projectionId, runId: input.job.id },
      at: finishedAt,
    }),
  }
}

function translateProjectionExecutionError(input: HeldProjectionJob, error: unknown): unknown {
  if (
    isSixbError(error) &&
    (error.code === "internal.unexpected" ||
      error.code === "projection.execution_failed" ||
      error.code === "storage.unavailable")
  ) {
    return error
  }

  const failure = createSixbError(
    "projection.execution_failed",
    summarizeErrorMessage(error, "Projection execution failed."),
    {
      cause: error,
      details: {
        projectionId: input.job.projectionId,
        runId: input.job.id,
        datasetId: input.job.datasetVersion.datasetId,
        versionId: input.job.datasetVersion.versionId,
      },
    }
  )
  const violation = findUniqueValueViolation(error)
  if (!violation) return failure

  // The run's operators need the two objects to fix the data; edits and Actions name neither.
  return withFailureMessage(
    failure,
    `Objects '${violation.holderPrimaryId}' and '${violation.claimantPrimaryId}' of ` +
      `'${violation.objectTypeId}' have the same '${violation.propertyId}', which must be unique.`
  )
}

/** The violation behind `error`, however many layers wrapped it as their cause. */
function findUniqueValueViolation(error: unknown): UniqueValueViolationError | undefined {
  const seen = new Set<unknown>()
  for (let current = error; current instanceof Error && !seen.has(current); ) {
    if (current instanceof UniqueValueViolationError) return current
    seen.add(current)
    current = current.cause
  }
  return undefined
}

type ProjectionSuccessfulCompletion =
  | { readonly protocol: "replacement" }
  | { readonly protocol: "telemetry"; readonly inputExhausted: true }

/** A run that ended without a failure: nothing is left to do or report. */
function isSettled(run: ProjectionRunRecord): boolean {
  return run.status === "succeeded" || run.status === "superseded"
}

async function findSettledRun(input: HeldProjectionJob): Promise<ProjectionRunRecord | null> {
  try {
    const run = await input.runtime.projectionRunsStorage.getById({
      projectId: input.runtime.projectId,
      id: input.job.id,
    })
    return run && isSettled(run) ? run : null
  } catch {
    return null
  }
}

function terminalResult(run: ProjectionRunRecord): ProjectionJobResult {
  return { run, replayedTerminal: true }
}

async function isPermanentFailure(
  input: HeldProjectionJob,
  execution: ClaimedProjectionExecution,
  error: unknown
): Promise<boolean> {
  if (error instanceof MaterializationObjectNotFoundError) {
    return missingTargetWaitedLongEnough(input, execution, error)
  }
  return isPermanentProjectionError(error)
}

function isPermanentProjectionError(error: unknown): boolean {
  if (isSixbError(error)) return !error.retryable
  if (error instanceof MaterializationValidationError) {
    return true
  }
  if (!isMaterializationConflictError(error)) return false
  return (
    error.kind === "idempotency" ||
    error.kind === "projection-fence" ||
    error.kind === "run-correlation"
  )
}

function isExplicitCancellation(error: unknown): error is MaterializationCancellationError {
  return error instanceof MaterializationCancellationError
}

/**
 * Whether a telemetry target has been missing long enough to give up on.
 *
 * `MaterializationObjectNotFoundError` extends `MaterializationValidationError`, which is the
 * right reading for a caller appending telemetry by hand and the wrong one for a projection: its
 * dataset can legitimately be materialized before the objects it references. Failing on the first
 * attempt turned a wait of milliseconds into a permanent hole — nothing retries a failed run, and
 * re-running the sync produces no new version when the source has not changed.
 *
 * The first attempt to find this object missing records the wait; later ones read it back and
 * compare. The batch it names is the run's own next ordinal, because the batch that failed is by
 * definition the one that did not commit.
 */
async function missingTargetWaitedLongEnough(
  input: HeldProjectionJob,
  execution: ClaimedProjectionExecution,
  error: MaterializationObjectNotFoundError
): Promise<boolean> {
  // Read and write both propagate. A storage failure here is not a wait that has run out: it
  // means the wait was never written down, and swallowing it would restart the window on every
  // attempt and leave the run running forever. Thrown, it leaves the run running, and the worker
  // hands it back to be tried again.
  const run = await input.runtime.projectionRunsStorage.getById({
    projectId: input.runtime.projectId,
    id: input.job.id,
  })
  const checkpoint = run?.telemetryCheckpoint
  if (!run || run.status !== "running" || !checkpoint) return false

  const waiting = run.missingTarget
  if (
    waiting &&
    waiting.objectTypeId === error.objectTypeId &&
    waiting.objectId === error.primaryId &&
    waiting.batchOrdinal === checkpoint.nextBatchOrdinal
  ) {
    const now = input.now?.() ?? Date.now()
    return now - waiting.firstSeenAt.getTime() >= MISSING_TARGET_GRACE_MS
  }

  await startMissingTargetWait(input, execution, error, checkpoint.nextBatchOrdinal)
  return false
}

async function startMissingTargetWait(
  input: HeldProjectionJob,
  execution: ClaimedProjectionExecution,
  error: MaterializationObjectNotFoundError,
  batchOrdinal: number
): Promise<void> {
  try {
    await input.runtime.projectionRunsStorage.recordMissingTarget({
      projectId: input.runtime.projectId,
      id: input.job.id,
      executionToken: execution.execution.executionToken,
      identity: input.job,
      missingTarget: {
        objectTypeId: error.objectTypeId,
        objectId: error.primaryId,
        batchOrdinal,
        firstSeenAt: new Date(input.now?.() ?? Date.now()),
      },
    })
  } catch (writeError) {
    // One expected loss: another claim took this run between the failure and this
    // write, so it owns the wait now and will record its own. Everything else — an unreachable
    // database, a rejected invariant, a provider bug — is a real failure and stays one.
    if (!isLostExecution(writeError)) throw writeError
  }
}

function isLostExecution(error: unknown): boolean {
  return isMaterializationConflictError(error) && error.kind === "execution-lost"
}
