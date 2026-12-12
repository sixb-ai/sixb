import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { SYSTEM_PRINCIPAL } from "../auth"
import { reportRunFailure } from "../error-reporting/capability"
import { captureSixbFailure } from "../errors/internal"
import type { DomainEventLog } from "../events"
import type { RunDispatcher } from "../execution/dispatch"
import { createPrimitiveExecutionRecord } from "../execution/durable"
import type { SchemaOrRef, ValueType } from "../ontology"
import type { Queues } from "../queues"
import type { SixbDefinitions } from "../runtime/definitions"
import { assertParamArtifactsUpdatable } from "../shared/params/artifact-refs"
import { assertParamUsersActive } from "../shared/params/user-refs"
import type {
  CreateExecutionInput,
  Storage,
  WorkflowRunJoinRecord,
  WorkflowRunRecord,
  WorkflowRunSimulation,
  WorkflowRunStorage,
} from "../storage"
import { WORKFLOW_RUN_FAILURE_CODES, WorkflowRunError } from "../storage"
import { joinJobId } from "../workers/job-ids"
import { runAdmissionTransaction } from "../workers/queued-run-dispatch"
import { wakeNextWorkflowRun, workflowRunConcurrencyKey } from "./concurrency"
import { WorkflowValidationError } from "./errors"
import type { WorkflowRunRequestResult } from "./request"
import { snapshotWorkflowInput } from "./snapshot"
import type { WorkflowDefinition, WorkflowIOSnapshot, WorkflowRunSource } from "./types"

export type AutomaticWorkflowExecutionSource =
  | { readonly type: "schedule"; readonly eventId: string }
  | { readonly type: "event"; readonly eventId: string }

/** One automatic match already resolved to a stable workflow run identity by the orchestrator. */
export interface AutomaticWorkflowRunDispatchInput {
  readonly workflowId: string
  readonly runId: string
  readonly input?: Readonly<Record<string, unknown>>
  readonly scheduleId: string
  readonly source: AutomaticWorkflowExecutionSource
  readonly correlationId: string
  readonly metadata?: Readonly<Record<string, string>>
}

export type WorkflowRunDispatchPort = RunDispatcher<
  AutomaticWorkflowRunDispatchInput,
  WorkflowRunRequestResult
>

export interface WorkflowRunDispatcherDependencies {
  readonly id: string
  readonly definitions: Pick<SixbDefinitions, "ontology" | "workflows">
  readonly storage: Storage
  readonly queues: Pick<Queues, "workflows">
  readonly events: DomainEventLog
}

interface DispatchWorkflowRunInput {
  readonly errorReporterHost: object
  readonly projectId: string
  readonly workflow: WorkflowDefinition
  readonly valueTypesById: ReadonlyMap<string, ValueType>
  readonly storage: Storage
  readonly queue: Queues["workflows"]
  readonly events: DomainEventLog
  readonly runId?: string
  readonly input?: Readonly<Record<string, unknown>>
  /** What the request decided for its steps' writebacks, admitted against the workflow. */
  readonly simulate?: WorkflowRunSimulation
  readonly source?: WorkflowRunSource
  readonly metadata?: Readonly<Record<string, string>>
  /**
   * The artifacts among these that the run's requester may change, to check a new run's input as
   * them.
   * Automatic runs have no requester: their input is stored data, never checked against a reader.
   */
  readonly updatableArtifacts?: (artifactIds: ReadonlySet<string>) => Promise<ReadonlySet<string>>
  /** Automatic callers own publication retries; validate provenance before any replay effect. */
  readonly validateExistingRun?: (run: WorkflowRunRecord) => Promise<void>
  /** The same, for a join an earlier delivery of an automatic request recorded. */
  readonly validateExistingJoin?: (join: WorkflowRunJoinRecord) => void
  readonly createExecution: (executionId: string, runId: string) => Promise<CreateExecutionInput>
}

interface PreparedWorkflowRun {
  readonly runId: string
  readonly snapshot: WorkflowIOSnapshot
  readonly simulate?: WorkflowRunSimulation
  /** Computed once, here, and stored with the run. */
  readonly concurrencyKey?: string
}

type PersistedWorkflowRun =
  | {
      readonly created: false
      readonly run: WorkflowRunRecord
    }
  | {
      /** A run of the same key that has not started, which the request joined. */
      readonly created: false
      readonly joined: true
      readonly run: WorkflowRunRecord
      readonly join: WorkflowRunJoinRecord
      /** The join was recorded by an earlier delivery of this same request. */
      readonly replayed: boolean
    }
  | {
      readonly created: true
      readonly run: WorkflowRunRecord
      readonly execution: CreateExecutionInput
      readonly queuedAt: Date
    }

/** Core-owned durable dispatch boundary used by automatic trigger runtimes. */
export class WorkflowRunDispatcher implements WorkflowRunDispatchPort {
  constructor(private readonly dependencies: WorkflowRunDispatcherDependencies) {}

  async dispatch(input: AutomaticWorkflowRunDispatchInput): Promise<WorkflowRunRequestResult> {
    assertAutomaticDispatchInput(input)
    const workflow = this.dependencies.definitions.workflows.getById(input.workflowId)
    if (!workflow) {
      throw new WorkflowValidationError(`[Sixb] Unknown workflow '${input.workflowId}'`)
    }

    return dispatchWorkflowRun({
      errorReporterHost: this.dependencies,
      projectId: this.dependencies.id,
      workflow,
      valueTypesById: this.dependencies.definitions.ontology.getValueTypesById(),
      storage: this.dependencies.storage,
      queue: this.dependencies.queues.workflows,
      events: this.dependencies.events,
      runId: input.runId,
      input: input.input,
      source: {
        type: "schedule",
        scheduleId: input.scheduleId,
        eventId: input.source.eventId,
        principal: SYSTEM_PRINCIPAL,
      },
      metadata: input.metadata,
      validateExistingRun: (run) => assertAutomaticExecutionIdentity(this.dependencies, input, run),
      validateExistingJoin: (join) => assertAutomaticJoinIdentity(input, join),
      createExecution: async (executionId, runId) =>
        createPrimitiveExecutionRecord({
          id: executionId,
          primitive: { kind: "workflow", id: workflow.id, runId },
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

/** Persist a workflow execution and run before publishing its queue job. */
export async function dispatchWorkflowRun(
  input: DispatchWorkflowRunInput
): Promise<WorkflowRunRequestResult> {
  const request = prepareWorkflowRun(input)
  const persisted = await persistWorkflowRun(input, request)
  if ("joined" in persisted) return joinWorkflowRun(input, persisted)

  if (!persisted.created) {
    await input.validateExistingRun?.(persisted.run)
    if (input.validateExistingRun && persisted.run.status === "queued") {
      // A queued run is also the recoverable intent when publication never completed.
      // Reuse the provider job identity, including after a successful but unacknowledged enqueue.
      await enqueueWorkflowRun(input, persisted.run)
    }
    return existingWorkflowRunResult(persisted.run)
  }
  return publishWorkflowRun(input, persisted)
}

function prepareWorkflowRun(input: DispatchWorkflowRunInput): PreparedWorkflowRun {
  const value = input.input ?? {}
  const snapshot = snapshotWorkflowInput({
    workflow: input.workflow,
    value,
    valueTypesById: input.valueTypesById,
  })
  const concurrencyKey = workflowRunConcurrencyKey(input.workflow, snapshot)

  return {
    runId: resolveWorkflowRunId(input.runId),
    snapshot,
    ...(input.simulate === undefined ? {} : { simulate: input.simulate }),
    ...(concurrencyKey === undefined ? {} : { concurrencyKey }),
  }
}

async function persistWorkflowRun(
  input: DispatchWorkflowRunInput,
  request: PreparedWorkflowRun
): Promise<PersistedWorkflowRun> {
  const workflowRuns = input.storage.workflowRuns
  if (!workflowRuns) {
    throw new WorkflowValidationError("[Sixb] Workflow run storage is not configured.")
  }

  const existing = await answerRunId(input, workflowRuns, request)
  if (existing) return existing

  // A replayed run keeps the input it was accepted with; only a new run checks its users.
  await assertParamUsersActive({
    auth: input.storage.auth,
    projectId: input.projectId,
    schemas: input.workflow.input as Readonly<Record<string, SchemaOrRef>>,
    values: request.snapshot,
    valueTypesById: input.valueTypesById,
    describe: (fieldId) => `Workflow "${input.workflow.id}" input '${fieldId}'`,
    invalid: (message) => new WorkflowValidationError(message),
  })

  if (input.updatableArtifacts) {
    await assertParamArtifactsUpdatable({
      updatable: input.updatableArtifacts,
      schemas: input.workflow.input as Readonly<Record<string, SchemaOrRef>>,
      values: request.snapshot,
      valueTypesById: input.valueTypesById,
      describe: (fieldId) => `Workflow "${input.workflow.id}" input '${fieldId}'`,
      invalid: (message) => new WorkflowValidationError(message),
    })
  }

  const execution = await input.createExecution(`exec_${randomUUID()}`, request.runId)
  const queuedAt = new Date()
  const joining = input.workflow.concurrency?.join === true && request.concurrencyKey !== undefined
  // A request that decided its writebacks runs as it decided: it joins no run, and none joins it.
  // It still takes the run id's lock below, or a request of that id joining at once would record
  // a join to another run, under the id of the run it queues.
  const joinKey = joining && request.simulate === undefined ? request.concurrencyKey : undefined

  try {
    return await runAdmissionTransaction(
      input.storage,
      { joinsQueuedRun: joining },
      async (tx): Promise<PersistedWorkflowRun> => {
        if (!tx.workflowRuns) {
          throw new WorkflowValidationError("[Sixb] Workflow run storage is not configured.")
        }

        // The same run id, asked for twice at once by a workflow that joins, whatever the key each
        // asks with: the second waits here, then finds what the first recorded, its run or its
        // join. A workflow that never joins records no join, and its run's primary key dedupes.
        if (joining) {
          await tx.workflowRuns.lockRunId({ projectId: input.projectId, id: request.runId })
        }

        const raced = await answerRunId(input, tx.workflowRuns, request)
        if (raced) return raced

        if (joinKey !== undefined) {
          // Locks the key until this commit: a request that finds nothing queues the run the
          // next one joins, and the run cannot start in between.
          // Neither a child, which its parent's cancel would take with the change, nor a retried
          // run, queued again with what it did, is one a new request joins.
          const waiting = await tx.workflowRuns.oldestQueued({
            projectId: input.projectId,
            workflowId: input.workflow.id,
            concurrencyKey: joinKey,
            joinable: true,
          })

          if (waiting) {
            const join = await tx.workflowRuns.joins.record({
              projectId: input.projectId,
              runId: request.runId,
              workflowId: input.workflow.id,
              joinedRunId: waiting.id,
              input: request.snapshot,
              ...(execution.requestedBy === undefined
                ? {}
                : { requestedBy: execution.requestedBy }),
              source: execution.source,
              correlationId: execution.correlationId,
            })
            return { run: waiting, created: false, joined: true, join, replayed: false }
          }
        }

        await tx.executions.create(execution)
        const run = await tx.workflowRuns.queue({
          projectId: input.projectId,
          id: request.runId,
          executionId: execution.id,
          workflowId: input.workflow.id,
          input: request.snapshot,
          ...(request.simulate === undefined ? {} : { simulate: request.simulate }),
          queuedAt,
          ...(request.concurrencyKey === undefined
            ? {}
            : { concurrencyKey: request.concurrencyKey }),
        })
        return { run, execution, queuedAt, created: true }
      }
    )
  } catch (error) {
    if (!(error instanceof WorkflowRunError)) throw error

    const raced = await answerRunId(input, workflowRuns, request)
    if (!raced) throw error
    return raced
  }
}

/**
 * What the request's run id already names, in one read: its run, or the join an earlier delivery
 * of the request recorded. Either answers the request, which then starts nothing.
 */
async function answerRunId(
  input: DispatchWorkflowRunInput,
  workflowRuns: WorkflowRunStorage,
  request: PreparedWorkflowRun
): Promise<PersistedWorkflowRun | null> {
  const named = await workflowRuns.getRequested({
    projectId: input.projectId,
    id: request.runId,
  })

  if (named.run) {
    assertExistingWorkflowRun(named.run, input.workflow.id, request)
    return { run: named.run, created: false }
  }

  return named.join ? answerJoin(input, workflowRuns, request, named.join) : null
}

/**
 * A join recorded under this request's run id: a trigger replayed, or a request retried, after it
 * joined. It answers with the run it joined, as a run of that id would answer with itself, so the
 * repeat starts nothing, however long ago that run ended.
 */
async function answerJoin(
  input: DispatchWorkflowRunInput,
  workflowRuns: WorkflowRunStorage,
  request: PreparedWorkflowRun,
  join: WorkflowRunJoinRecord
): Promise<Extract<PersistedWorkflowRun, { readonly joined: true }>> {
  const sameRequest =
    join.workflowId === input.workflow.id &&
    isDeepStrictEqual(join.input, request.snapshot) &&
    request.simulate === undefined
  if (!sameRequest) {
    throw new WorkflowValidationError(
      `[Sixb] Workflow run '${request.runId}' already exists with a different request payload.`
    )
  }
  input.validateExistingJoin?.(join)

  const run = await workflowRuns.getById({ projectId: input.projectId, id: join.joinedRunId })
  if (!run) {
    throw new WorkflowRunError(
      `[Sixb] Workflow run '${request.runId}' joined run '${join.joinedRunId}', which is gone.`
    )
  }

  return { run, created: false, joined: true, join, replayed: true }
}

/**
 * A request that joined a queued run gets that run back. Its own job may be gone, so the request
 * brings one under the join id: however many join, the run gets one more job, as syncs do. A
 * repeat of a request that joined asks for that job again only as a trigger does, for a run still
 * queued: a caller repeating itself is answered, as for any run it already has.
 */
async function joinWorkflowRun(
  input: DispatchWorkflowRunInput,
  joined: Extract<PersistedWorkflowRun, { readonly joined: true }>
): Promise<WorkflowRunRequestResult> {
  const { run } = joined
  const republish = !joined.replayed || (input.validateExistingJoin && run.status === "queued")
  if (!republish) return existingWorkflowRunResult(run)

  const jobId = joinJobId(run.id)

  const [job] = await input.queue.enqueue({
    projectId: input.projectId,
    jobs: [
      {
        id: jobId,
        type: "workflow.run.requested",
        payload: { runId: run.id },
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      },
    ],
  })
  if (!job || job.id !== jobId) {
    throw new WorkflowRunError(`[Sixb] Queue did not acknowledge workflow run '${run.id}'.`)
  }

  return { ...existingWorkflowRunResult(run), jobId }
}

async function publishWorkflowRun(
  input: DispatchWorkflowRunInput,
  persisted: Extract<PersistedWorkflowRun, { readonly created: true }>
): Promise<WorkflowRunRequestResult> {
  let job: Awaited<ReturnType<Queues["workflows"]["enqueue"]>>[number] | undefined
  try {
    job = await enqueueWorkflowRun(input, persisted.run)
  } catch (error) {
    // Automatic dispatch retries the same run. Do not turn an uncertain enqueue into
    // a terminal business failure: the queue may have accepted it before losing the reply.
    if (!input.validateExistingRun) await failWorkflowRunPublication(input, persisted.run, error)
    throw error
  }

  await input.events.emit(
    {
      events: [
        {
          type: "workflow.run.queued",
          payload: {
            workflowId: persisted.run.workflowId,
            runId: persisted.run.id,
            queuedAt: persisted.queuedAt.toISOString(),
            ...(job?.id ? { jobId: job.id } : {}),
            ...(input.source === undefined ? {} : { source: input.source }),
            ...(persisted.run.concurrencyKey === undefined
              ? {}
              : { concurrencyKey: persisted.run.concurrencyKey }),
          },
        },
      ],
      correlationId: persisted.execution.correlationId,
    },
    { source: "Sixb" }
  )

  return {
    workflowId: persisted.run.workflowId,
    runId: persisted.run.id,
    queuedAt: persisted.queuedAt.toISOString(),
    jobId: job?.id,
    created: true,
  }
}

async function enqueueWorkflowRun(
  input: DispatchWorkflowRunInput,
  run: WorkflowRunRecord
): Promise<Awaited<ReturnType<Queues["workflows"]["enqueue"]>>[number]> {
  const [job] = await input.queue.enqueue({
    projectId: input.projectId,
    jobs: [
      {
        // Stable, so publishing a run's job twice leaves one job in the queue.
        id: run.id,
        type: "workflow.run.requested",
        payload: { runId: run.id },
        ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
      },
    ],
  })
  if (!job || job.id !== run.id) {
    throw new WorkflowRunError(`[Sixb] Queue did not acknowledge workflow run '${run.id}'.`)
  }
  return job
}

async function failWorkflowRunPublication(
  input: DispatchWorkflowRunInput,
  run: WorkflowRunRecord,
  error: unknown
): Promise<void> {
  const workflowRuns = input.storage.workflowRuns
  if (!workflowRuns) {
    throw new WorkflowValidationError("[Sixb] Workflow run storage is not configured.")
  }
  const failure = captureSixbFailure(error, {
    allowedCodes: WORKFLOW_RUN_FAILURE_CODES,
    defaultCode: "internal.unexpected",
    details: { workflowId: run.workflowId, runId: run.id },
  })
  const failed = await workflowRuns.finish({
    projectId: input.projectId,
    id: run.id,
    status: "failed",
    error: failure,
  })
  // A younger run of its key may wait behind it, as a run requested before it.
  await wakeNextWorkflowRun(input.queue, workflowRuns, failed)
  reportRunFailure(input.errorReporterHost, error, {
    projectId: input.projectId,
    runKind: "workflow",
    run: { runId: run.id, workflowId: run.workflowId },
    failure,
  })
}

function resolveWorkflowRunId(runId: string | undefined): string {
  if (runId === undefined) return `run_${randomUUID()}`
  if (!runId.trim()) {
    throw new WorkflowValidationError("[Sixb] Workflow run id must not be empty")
  }
  return runId
}

function assertExistingWorkflowRun(
  existing: WorkflowRunRecord,
  workflowId: string,
  request: PreparedWorkflowRun
): void {
  const sameRequest =
    existing.workflowId === workflowId &&
    isDeepStrictEqual(existing.input, request.snapshot) &&
    isDeepStrictEqual(existing.simulate, request.simulate)
  if (!sameRequest) {
    throw new WorkflowValidationError(
      `[Sixb] Workflow run '${existing.id}' already exists with a different request payload.`
    )
  }
}

function existingWorkflowRunResult(existing: WorkflowRunRecord): WorkflowRunRequestResult {
  return {
    workflowId: existing.workflowId,
    runId: existing.id,
    queuedAt: (existing.queuedAt ?? existing.startedAt).toISOString(),
    created: false,
  }
}

function assertAutomaticDispatchInput(input: AutomaticWorkflowRunDispatchInput): void {
  assertNonBlank(input.workflowId, "Workflow id")
  assertNonBlank(input.runId, "Workflow run id")
  assertNonBlank(input.scheduleId, "Workflow schedule id")
  assertNonBlank(input.source.eventId, "Workflow source event id")
  assertNonBlank(input.correlationId, "Workflow correlation id")
}

async function assertAutomaticExecutionIdentity(
  dependencies: WorkflowRunDispatcherDependencies,
  input: AutomaticWorkflowRunDispatchInput,
  run: WorkflowRunRecord
): Promise<void> {
  const execution = await dependencies.storage.executions.getById({
    projectId: dependencies.id,
    id: run.executionId,
  })
  if (
    !execution ||
    execution.source.type !== input.source.type ||
    execution.source.eventId !== input.source.eventId ||
    execution.correlationId !== input.correlationId ||
    execution.requestedBy !== undefined
  ) {
    throw new WorkflowValidationError(
      `[Sixb] Workflow run '${run.id}' already exists with different automatic provenance.`
    )
  }
}

/** A join an earlier delivery of this trigger recorded carries the trigger's own provenance. */
function assertAutomaticJoinIdentity(
  input: AutomaticWorkflowRunDispatchInput,
  join: WorkflowRunJoinRecord
): void {
  if (
    join.source.type !== input.source.type ||
    !("eventId" in join.source) ||
    join.source.eventId !== input.source.eventId ||
    join.correlationId !== input.correlationId ||
    join.requestedBy !== undefined
  ) {
    throw new WorkflowValidationError(
      `[Sixb] Workflow run '${input.runId}' already exists with different automatic provenance.`
    )
  }
}

function assertNonBlank(value: string, label: string): void {
  if (!value.trim()) throw new WorkflowValidationError(`[Sixb] ${label} must not be empty.`)
}
