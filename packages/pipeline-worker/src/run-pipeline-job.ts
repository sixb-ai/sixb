import type { PipelineDefinition, SixbFailure } from "@sixb/core"
import { captureSixbFailure, createSixbError, withFailureMessage } from "@sixb/core/internal/errors"
import { appendEventsIn } from "@sixb/core/internal/events"
import { resolveLoggingService } from "@sixb/core/internal/logging"
import {
  pipelineRunFinishedEvent,
  pipelineRunStartedEvent,
  pipelineStepFinishedEvent,
  pipelineStepPosition,
} from "@sixb/core/internal/pipelines"
import type { DatasetVersionRef } from "@sixb/core/lake-storage"
import {
  type FinishPipelineRunInput,
  PIPELINE_RUN_FAILURE_CODES,
  type PipelineRunFailureCode,
  type PipelineRunRecord,
  type PipelineStepRunRecord,
} from "@sixb/core/storage"
import {
  CommitNotRecordedError,
  createPipelineBookkeepingError,
  createPipelineStepFailure,
  requireFinishedAt,
  requirePipeline,
  statusForFailure,
  throwIfAborted,
  unwrapPipelineStepFailure,
} from "./errors"
import { runStep } from "./run-step"
import { writeRun } from "./run-writes"
import { findUnreadyInputs, type UnreadyStepInput } from "./step-inputs"
import type {
  PipelineJob,
  PipelineRunResult,
  PipelineStepRunResult,
  PipelineWorkerContext,
  RunPipelineJobInput,
} from "./types"

/**
 * Run what is left of one Pipeline run this worker holds, and record how it ended.
 *
 * A run that resumes goes through the steps in order and skips those on record as succeeded: the
 * first one that is not is where the last execution stopped.
 *
 * A stopped worker writes nothing here: the run stays running, and the next claim takes it up.
 */
export async function runPipelineJob(input: RunPipelineJobInput): Promise<PipelineRunResult> {
  const { runtime, claim } = input
  const { run: durableRun } = claim
  const job = {
    id: durableRun.id,
    pipelineId: durableRun.pipelineId,
    executionToken: claim.execution.token,
    correlationId: input.correlationId,
  }
  const signal = input.signal ?? new AbortController().signal

  if (durableRun.projectId !== runtime.id) {
    throw new Error(
      `[SixbPipelineWorker] Pipeline run '${durableRun.id}' belongs to project '${durableRun.projectId}', not '${runtime.id}'.`
    )
  }

  throwIfAborted(signal)

  // Keyed by the start, so whichever claim goes first says so once, before anything else is done.
  await appendEventsIn(runtime.storage, {
    projectId: runtime.id,
    correlationId: input.correlationId,
    events: [pipelineRunStartedEvent(durableRun)],
  })

  const logSession = resolveLoggingService(runtime.id, runtime.logging).startExecution({
    kind: "pipeline",
    id: job.id,
    definitionId: job.pipelineId,
  })
  const steps: PipelineStepRunResult[] = []
  let output: DatasetVersionRef | undefined
  let finished = false

  try {
    const pipeline = requirePipeline(runtime.pipelines.getById(job.pipelineId), job)
    const recordedSteps = await readRecordedSteps(input)

    // Nothing to compute from yet. Not a failure: the run ends before its first step, and a run
    // queued once the input has a version reads it.
    const unready = recordedSteps.size === 0 ? await findUnreadyInputs({ runtime, pipeline }) : []
    if (unready.length > 0) {
      const run = await finishRun(runtime, job, {
        status: "cancelled",
        error: inputsNotReady(job, unready),
      })

      finished = true
      return { run, steps }
    }

    for (const [stepIndex, node] of pipeline.graph.nodes.entries()) {
      const recorded = recordedSteps.get(node.step.id)

      if (recorded?.status === "succeeded") {
        output = recorded.output
        continue
      }

      // The execution that ended this step died before ending the run with it.
      if (recorded && recorded.status !== "running") {
        throw createPipelineStepFailure({
          pipelineId: pipeline.id,
          pipelineRunId: job.id,
          stepId: node.step.id,
          stepRunId: recorded.id,
          cause: new Error(recorded.error?.message ?? `Step ended as ${recorded.status}.`),
        })
      }

      const stepResult = await runStep({
        runtime,
        pipeline,
        step: node.step,
        stepIndex,
        job,
        signal,
        logSession,
        recorded,
        givenUp: claim.givenUp,
      })

      steps.push(stepResult)
      output = stepResult.version
    }

    await cancelStepsNoLongerDefined(input, pipeline, recordedSteps)

    let run: PipelineRunRecord
    try {
      run = await finishRun(runtime, job, {
        status: "succeeded",
        output: output ? { datasetId: output.datasetId, versionId: output.versionId } : undefined,
      })
    } catch (error) {
      if (output) {
        throw createPipelineBookkeepingError({
          pipelineId: pipeline.id,
          runId: job.id,
          version: output,
          cause: error,
        })
      }
      throw error
    }
    const finishedRun = {
      ...run,
      finishedAt: requireFinishedAt({
        pipelineId: pipeline.id,
        runId: job.id,
        finishedAt: run.finishedAt,
      }),
    }

    finished = true
    return { run: finishedRun, steps, version: steps.at(-1)?.version }
  } catch (error) {
    const reportedError = unwrapPipelineStepFailure(error)

    if (!finished && !signal.aborted && !(error instanceof CommitNotRecordedError)) {
      const status = statusForFailure(error)
      try {
        const failure = captureSixbFailure(error, {
          allowedCodes: PIPELINE_RUN_FAILURE_CODES,
          defaultCode: status === "cancelled" ? "runtime.cancelled" : "internal.unexpected",
          details: { pipelineId: durableRun.pipelineId, runId: job.id },
        })
        if (reportedError === claim.givenUp) await failRunningSteps(input, failure)

        const run = await finishRun(runtime, job, { status, error: failure })
        if (status === "failed") input.onRunFailed?.(reportedError, run, failure)
      } catch {
        // The run did not transition: a later claim, or the execution that holds it, ends it.
      }
    }

    throw reportedError
  } finally {
    await logSession.flush()
  }
}

/** How a run ends: what `finish` takes, but for the run, which the job names. */
type PipelineRunEnd = FinishPipelineRunInput extends infer TInput
  ? TInput extends unknown
    ? Omit<TInput, "id" | "projectId" | "executionToken">
    : never
  : never

function finishRun(
  runtime: PipelineWorkerContext,
  job: PipelineJob,
  end: PipelineRunEnd
): Promise<PipelineRunRecord> {
  return writeRun(
    runtime,
    job,
    (runs) =>
      runs.finish({
        projectId: runtime.id,
        id: job.id,
        executionToken: job.executionToken,
        ...end,
      }),
    (finished) => [pipelineRunFinishedEvent(finished)]
  )
}

/** Why a run ended before its first step, as the run keeps it. */
function inputsNotReady(
  job: Pick<PipelineJob, "id" | "pipelineId">,
  unready: readonly UnreadyStepInput[]
): SixbFailure<PipelineRunFailureCode> {
  const waitingFor = unready
    .map(
      ({ datasetId, name, stepId }) =>
        `Dataset '${datasetId}' (input '${name}' of step '${stepId}') has no committed version yet.`
    )
    .join(" ")

  const error = createSixbError(
    "pipeline.inputs_not_ready",
    `[SixbPipelineWorker] Pipeline run '${job.id}' did not run. ${waitingFor}`,
    {
      details: {
        pipelineId: job.pipelineId,
        runId: job.id,
        datasetIds: unready.map(({ datasetId }) => datasetId),
      },
    }
  )

  return captureSixbFailure(withFailureMessage(error, waitingFor), {
    allowedCodes: PIPELINE_RUN_FAILURE_CODES,
    defaultCode: "pipeline.inputs_not_ready",
  })
}

/**
 * What earlier executions recorded of this run, by step id: a deploy can move a step, and a step
 * that committed must be found wherever it now stands. A run that just started has no history.
 */
async function readRecordedSteps(
  input: RunPipelineJobInput
): Promise<ReadonlyMap<string, PipelineStepRunRecord>> {
  if (input.claim.outcome === "started") return new Map()

  const { steps } = await input.runtime.pipelineRunsStorage.listSteps({
    projectId: input.runtime.id,
    pipelineRunId: input.claim.run.id,
    order: "asc",
  })

  return new Map(steps.map((step) => [step.stepId, step]))
}

/** A step a deploy removed was left running by an execution that is gone, and nothing resumes it. */
async function cancelStepsNoLongerDefined(
  input: RunPipelineJobInput,
  pipeline: PipelineDefinition,
  recordedSteps: ReadonlyMap<string, PipelineStepRunRecord>
): Promise<void> {
  const defined = new Set(pipeline.graph.nodes.map((node) => node.step.id))

  for (const step of recordedSteps.values()) {
    if (step.status === "running" && !defined.has(step.stepId)) {
      await endStep(input, step, [...recordedSteps.values()], { status: "cancelled" })
    }
  }
}

/** A run given up on ends with the steps its lost executions left running. */
async function failRunningSteps(
  input: RunPipelineJobInput,
  failure: SixbFailure<PipelineRunFailureCode>
): Promise<void> {
  const { steps } = await input.runtime.pipelineRunsStorage.listSteps({
    projectId: input.runtime.id,
    pipelineRunId: input.claim.run.id,
    order: "asc",
  })

  for (const step of steps) {
    if (step.status === "running") {
      await endStep(input, step, steps, { status: "failed", error: failure })
    }
  }
}

/** Ends one of the steps the run recorded, and logs it, for a step no execution is running. */
async function endStep(
  { runtime, claim, correlationId }: RunPipelineJobInput,
  step: PipelineStepRunRecord,
  steps: readonly PipelineStepRunRecord[],
  end:
    | { readonly status: "cancelled" }
    | { readonly status: "failed"; readonly error: SixbFailure<PipelineRunFailureCode> }
): Promise<void> {
  const pipeline = runtime.pipelines.getById(claim.run.pipelineId)

  await writeRun(
    runtime,
    { correlationId },
    (runs) =>
      runs.finishStep({
        ...end,
        projectId: runtime.id,
        id: step.id,
        executionToken: claim.execution.token,
      }),
    (ended) => [pipelineStepFinishedEvent(ended, pipelineStepPosition(pipeline, steps, ended))]
  )
}
