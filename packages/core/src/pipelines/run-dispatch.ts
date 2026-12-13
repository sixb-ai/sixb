import type { RunDispatcher } from "../execution/dispatch"
import { createPrimitiveExecutionRecord } from "../execution/durable"
import type { SixbDefinitions } from "../runtime/definitions"
import type { CreateExecutionInput, PipelineRunRecord, RunJoinRecord, Storage } from "../storage"
import { PipelineRunError } from "../storage"
import {
  type AdmissionRunStore,
  admitRun,
  hasAutomaticRunProvenance,
  type RunAdmissionPrimitive,
} from "../workers/run-admission"
import { pipelineRunSize } from "./builders"
import { PipelineError } from "./errors"
import type { PipelineRunRequestOptions, PipelineRunRequestResult } from "./request"
import type { PipelineDefinition } from "./types"

export type AutomaticPipelineExecutionSource =
  | { readonly type: "schedule"; readonly eventId: string }
  | { readonly type: "event"; readonly eventId: string }
  | { readonly type: "datasetVersion"; readonly datasetId: string; readonly versionId: string }

export interface AutomaticPipelineRunDispatchInput extends PipelineRunRequestOptions {
  readonly pipelineId: string
  readonly runId: string
  readonly source: AutomaticPipelineExecutionSource
  readonly correlationId: string
}

export type PipelineRunDispatchPort = RunDispatcher<
  AutomaticPipelineRunDispatchInput,
  PipelineRunRequestResult
>

export interface PipelineRunDispatcherDependencies {
  readonly id: string
  readonly definitions: Pick<SixbDefinitions, "pipelines">
  readonly storage: Storage
}

interface DispatchPipelineRunInput extends PipelineRunRequestOptions {
  readonly projectId: string
  readonly pipeline: PipelineDefinition
  readonly storage: Storage
  readonly createExecution: (executionId: string, runId: string) => Promise<CreateExecutionInput>
  readonly validateExistingRun?: (run: PipelineRunRecord, storage: Storage) => Promise<void>
  readonly validateExistingJoin?: (join: RunJoinRecord) => void
  /** A trigger, not a caller (see `AdmitRunInput`). */
  readonly automatic?: boolean
  /** Return a run of this Pipeline that has not started yet instead of queueing another one. */
  readonly joinQueuedRun?: boolean
}

/** Core-owned durable dispatch boundary used by automatic Pipeline triggers. */
export class PipelineRunDispatcher implements PipelineRunDispatchPort {
  constructor(private readonly dependencies: PipelineRunDispatcherDependencies) {}

  async dispatch(input: AutomaticPipelineRunDispatchInput): Promise<PipelineRunRequestResult> {
    assertAutomaticDispatchInput(input)
    const pipeline = this.dependencies.definitions.pipelines.getById(input.pipelineId)
    if (!pipeline) throw new PipelineError(`[Sixb] Unknown pipeline '${input.pipelineId}'`)

    return dispatchPipelineRun({
      projectId: this.dependencies.id,
      pipeline,
      storage: this.dependencies.storage,
      runId: input.runId,
      automatic: true,
      validateExistingRun: (run, storage) =>
        assertAutomaticExecutionIdentity(storage, this.dependencies.id, input, run),
      validateExistingJoin: (join) => assertAutomaticJoinIdentity(input, join),
      joinQueuedRun: true,
      createExecution: async (executionId, runId) =>
        createPrimitiveExecutionRecord({
          id: executionId,
          primitive: { kind: "pipeline", id: pipeline.id, runId },
          origin: {
            type: "automatic",
            projectId: this.dependencies.id,
            source: input.source,
            correlationId: input.correlationId,
          },
        }),
    })
  }
}

/** Persist a Pipeline execution and queued run, which a pipeline worker claims. */
export async function dispatchPipelineRun(
  input: DispatchPipelineRunInput
): Promise<PipelineRunRequestResult> {
  const { run, created } = await admitRun({
    primitive: pipelineRunAdmission(input),
    projectId: input.projectId,
    storage: input.storage,
    runId: input.runId,
    createExecution: input.createExecution,
    validateExistingRun: input.validateExistingRun,
    validateExistingJoin: input.validateExistingJoin,
    automatic: input.automatic,
    joinQueuedRun: input.joinQueuedRun,
  })

  return {
    pipelineId: run.pipelineId,
    runId: run.id,
    queuedAt: run.queuedAt.toISOString(),
    created,
  }
}

/**
 * A run that has not started reads each input's latest version when its steps start, so any queued
 * run of this Pipeline already covers a trigger that arrives now.
 */
function pipelineRunAdmission(
  input: DispatchPipelineRunInput
): RunAdmissionPrimitive<PipelineRunRecord> {
  return {
    label: "Pipeline",
    store: (storage) => pipelineRunStore(input, requirePipelineRunStorage(storage)),
    matches: (run) => run.pipelineId === input.pipeline.id,
    RunError: PipelineRunError,
    RequestError: PipelineError,
  }
}

function pipelineRunStore(
  input: DispatchPipelineRunInput,
  runs: NonNullable<Storage["pipelineRuns"]>
): AdmissionRunStore<PipelineRunRecord> {
  const { projectId, pipeline } = input

  return {
    getById: (params) => runs.getById(params),
    getRequested: (params) => runs.getRequested(params),
    lockRunId: (params) => runs.lockRunId(params),
    joins: runs.joins,
    oldestQueued: ({ queuedAfter }) =>
      runs.oldestQueued({ projectId, pipelineId: pipeline.id, queuedAfter }),

    queue: (run) =>
      runs.queue({
        projectId,
        id: run.id,
        executionId: run.executionId,
        pipelineId: pipeline.id,
        size: pipelineRunSize(pipeline),
        queuedAt: run.queuedAt,
      }),
  }
}

function requirePipelineRunStorage(storage: Storage): NonNullable<Storage["pipelineRuns"]> {
  if (!storage.pipelineRuns) {
    throw new PipelineError("[Sixb] Pipeline run storage is not configured.")
  }
  return storage.pipelineRuns
}

function assertAutomaticDispatchInput(input: AutomaticPipelineRunDispatchInput): void {
  assertNonBlank(input.pipelineId, "Pipeline id")
  assertNonBlank(input.runId, "Pipeline run id")
  if (input.source.type !== "datasetVersion") {
    assertNonBlank(input.source.eventId, "Pipeline source event id")
  }
  assertNonBlank(input.correlationId, "Pipeline correlation id")
}

async function assertAutomaticExecutionIdentity(
  storage: Storage,
  projectId: string,
  input: AutomaticPipelineRunDispatchInput,
  run: PipelineRunRecord
): Promise<void> {
  const execution = await storage.executions.getById({ projectId, id: run.executionId })
  if (!hasAutomaticRunProvenance(execution, input)) {
    throw new PipelineError(
      `[Sixb] Pipeline run '${run.id}' already exists with different automatic provenance.`
    )
  }
}

/** A join an earlier delivery of this trigger recorded carries the trigger's own provenance. */
function assertAutomaticJoinIdentity(
  input: AutomaticPipelineRunDispatchInput,
  join: RunJoinRecord
): void {
  if (!hasAutomaticRunProvenance(join, input)) {
    throw new PipelineError(
      `[Sixb] Pipeline run '${join.runId}' already exists with different automatic provenance.`
    )
  }
}

function assertNonBlank(value: string, label: string): void {
  if (!value.trim()) throw new PipelineError(`[Sixb] ${label} must not be empty.`)
}
