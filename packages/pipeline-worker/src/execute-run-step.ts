import type {
  DatasetDefinition,
  DatasetRow,
  PipelineDefinition,
  PipelineStepDefinition,
  PipelineStepRunContext,
} from "@sixb/core"
import { createSixbError } from "@sixb/core/internal/errors"
import { runStepLineage } from "@sixb/core/internal/pipelines"
import { type DatasetVersion, resolveStepLineage } from "@sixb/core/lake-storage"
import { throwIfAborted } from "./errors"
import { createStepInputs, type ResolvedStepInput } from "./step-inputs"
import type { PipelineJob, PipelineLogSession, PipelineWorkerContext } from "./types"

export async function executeRunStep(input: {
  readonly runtime: PipelineWorkerContext
  readonly pipeline: PipelineDefinition
  readonly step: PipelineStepDefinition
  readonly job: PipelineJob
  readonly signal: AbortSignal
  readonly logSession: PipelineLogSession
  readonly outputDataset: DatasetDefinition
  readonly expectedLatestVersionId: string | null
  readonly resolvedInputs: readonly ResolvedStepInput[]
  readonly beforeCommit: () => Promise<void>
}): Promise<{
  readonly version: DatasetVersion
  readonly versionCreated: boolean
  readonly rowsWritten: number
}> {
  const { runtime, pipeline, step, job, signal, outputDataset, resolvedInputs } = input

  if (step.executor.kind !== "run") {
    throw createSixbError(
      "internal.unexpected",
      `[SixbPipelineWorker] Pipeline '${pipeline.id}' step '${step.id}' uses SQL execution, which is not supported by the run step executor.`,
      {
        details: {
          pipelineId: pipeline.id,
          pipelineRunId: job.id,
          stepId: step.id,
          datasetId: outputDataset.id,
        },
      }
    )
  }

  const logger = input.logSession.withContext({ stepId: step.id })
  let rowsWritten = 0
  const write = await runtime.lakeStorage.beginWrite({
    dataset: outputDataset,
    mode: step.mode,
    inputs: resolvedInputs.map((resolved) => resolved.ref),
    producer: { kind: "pipeline", id: pipeline.id, runId: job.id, stepId: step.id },
    // Through every upstream hop: each column the step reads stands for what its input version
    // records. The output is the only registered dataset the step's own lineage reads.
    lineage: resolveStepLineage(
      runStepLineage(step, new Map([[outputDataset.id, outputDataset]])),
      resolvedInputs.map((resolved) => resolved.version)
    ),
  })

  try {
    const context: PipelineStepRunContext = {
      projectId: runtime.id,
      pipelineId: pipeline.id,
      stepId: step.id,
      runId: job.id,
      signal,
      logger,
      inputs: createStepInputs({
        lakeStorage: runtime.lakeStorage,
        pipeline,
        step,
        resolvedInputs,
        signal,
      }),
      output: {
        async writeRows(rows) {
          await write.writeRows(
            countRowsWritten(rows, signal, () => {
              rowsWritten += 1
            })
          )
        },
      },
    }

    await step.executor.handler(context)
    throwIfAborted(signal)
    await input.beforeCommit()

    const commit = await write.commit({
      expectedLatestVersionId: input.expectedLatestVersionId,
      commitMessage: `pipeline ${pipeline.id} step ${step.id} run ${job.id}`,
    })
    const { outcome, ...version } = commit

    return {
      version,
      versionCreated: outcome === "created",
      rowsWritten,
    }
  } catch (error) {
    await write.abort().catch(() => {})
    throw error
  }
}

async function* countRowsWritten(
  rows: Iterable<DatasetRow> | AsyncIterable<DatasetRow>,
  signal: AbortSignal,
  onWritten: () => void
): AsyncIterable<DatasetRow> {
  for await (const row of rows) {
    throwIfAborted(signal)
    yield row
    onWritten()
  }
}
