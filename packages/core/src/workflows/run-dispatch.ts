import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { SYSTEM_PRINCIPAL } from "../auth"
import type { DomainEventLog } from "../events"
import type { RunDispatcher } from "../execution/dispatch"
import { createPrimitiveExecutionRecord } from "../execution/durable"
import type { SchemaOrRef, ValueType } from "../ontology"
import type { SixbDefinitions } from "../runtime/definitions"
import { assertParamArtifactsUpdatable } from "../shared/params/artifact-refs"
import { assertParamUsersActive } from "../shared/params/user-refs"
import type {
  CreateExecutionInput,
  Storage,
  StorageTransaction,
  WorkflowRunJoinRecord,
  WorkflowRunRecord,
  WorkflowRunSimulation,
  WorkflowRunStorage,
} from "../storage"
import { WorkflowRunError } from "../storage"
import { runAdmissionTransaction } from "../workers/run-admission"
import { workflowRunConcurrencyKey } from "./concurrency"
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
}

export type WorkflowRunDispatchPort = RunDispatcher<
  AutomaticWorkflowRunDispatchInput,
  WorkflowRunRequestResult
>

export interface WorkflowRunDispatcherDependencies {
  readonly id: string
  readonly definitions: Pick<SixbDefinitions, "ontology" | "workflows">
  readonly storage: Storage
  readonly events: DomainEventLog
}

interface DispatchWorkflowRunInput {
  readonly projectId: string
  readonly workflow: WorkflowDefinition
  readonly valueTypesById: ReadonlyMap<string, ValueType>
  readonly storage: Storage
  readonly events: DomainEventLog
  readonly runId?: string
  readonly input?: Readonly<Record<string, unknown>>
  /** What the request decided for its steps' writebacks, admitted against the workflow. */
  readonly simulate?: WorkflowRunSimulation
  readonly source?: WorkflowRunSource
  /**
   * The artifacts among these that the run's requester may change, to check a new run's input as
   * them.
   * Automatic runs have no requester: their input is stored data, never checked against a reader.
   */
  readonly updatableArtifacts?: (artifactIds: ReadonlySet<string>) => Promise<ReadonlySet<string>>
  /** An automatic run names its run: one it already created must carry its provenance. */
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
    }

/** Core-owned durable dispatch boundary used by automatic trigger runtimes. */
export class WorkflowRunDispatcher implements WorkflowRunDispatchPort {
  constructor(private readonly dependencies: WorkflowRunDispatcherDependencies) {}

  async dispatch(input: AutomaticWorkflowRunDispatchInput): Promise<WorkflowRunRequestResult> {
    return dispatchWorkflowRun(this.automaticDispatch(input))
  }

  /**
   * Admits the runs of these requests that nothing answers yet in one transaction: their
   * executions in one statement, their runs in another. Every other request is dispatched alone
   * after it, as `dispatch` would: one that is malformed, one whose run id already names a run or
   * a join, one whose workflow joins queued runs, and one whose input names a user no longer
   * active. Without batch writes in the storage, each is dispatched alone.
   */
  async dispatchMany(
    inputs: readonly AutomaticWorkflowRunDispatchInput[]
  ): Promise<readonly PromiseSettledResult<WorkflowRunRequestResult>[]> {
    const workflowRuns = this.dependencies.storage.workflowRuns
    const findRequested = workflowRuns?.findRequested?.bind(workflowRuns)
    if (!findRequested || !workflowRuns?.queueMany) {
      return settleEach(inputs, (input) => this.dispatch(input))
    }

    const batched = await this.newRuns(inputs, findRequested)
    const queued = await this.queueTogether(batched)

    // Each run's event carries its own correlation: one append each, all at once.
    const announced = new Map(
      await Promise.all(
        [...queued].map(
          async ([index, persisted]) =>
            [index, await announceWorkflowRun(persisted.input, persisted)] as const
        )
      )
    )

    const results: PromiseSettledResult<WorkflowRunRequestResult>[] = []
    for (const [index, input] of inputs.entries()) {
      const value = announced.get(index)
      results.push(
        value ? { status: "fulfilled", value } : await settle(() => this.dispatch(input))
      )
    }
    return results
  }

  /**
   * The requests that create a run, by position, each checked as `dispatch` checks a new run's.
   * Those left out are dispatched alone, which answers them or fails them as it always does.
   */
  private async newRuns(
    inputs: readonly AutomaticWorkflowRunDispatchInput[],
    findRequested: NonNullable<WorkflowRunStorage["findRequested"]>
  ): Promise<ReadonlyMap<number, BatchedWorkflowRun>> {
    const prepared = new Map<number, BatchedWorkflowRun>()
    const runIds = new Set<string>()

    for (const [index, input] of inputs.entries()) {
      try {
        const dispatch = this.automaticDispatch(input)
        if (dispatch.workflow.concurrency?.join === true) continue

        const request = prepareWorkflowRun(dispatch)
        // A run id asked for twice is answered, the second time, by the run the first queues.
        if (runIds.has(request.runId)) continue

        runIds.add(request.runId)
        prepared.set(index, { input: dispatch, request })
      } catch {
        // Dispatched alone, it fails the same way, and its failure is reported as one.
      }
    }

    const answered = await findRequested({
      projectId: this.dependencies.id,
      ids: [...runIds],
    })

    const created = new Map<number, BatchedWorkflowRun>()
    for (const [index, run] of prepared) {
      if (answered.has(run.request.runId)) continue

      try {
        await assertNewWorkflowRunInput(run.input, run.request)
        created.set(index, run)
      } catch {
        // As above: dispatched alone, it fails the same way.
      }
    }
    return created
  }

  /** One transaction for every new run: all of them are queued, or none and this throws. */
  private async queueTogether(
    batched: ReadonlyMap<number, BatchedWorkflowRun>
  ): Promise<ReadonlyMap<number, QueuedWorkflowRun>> {
    if (batched.size === 0) return new Map()

    const runs = await Promise.all(
      [...batched].map(async ([index, { input, request }]) => ({
        index,
        input,
        request,
        execution: await input.createExecution(`exec_${randomUUID()}`, request.runId),
      }))
    )

    const queueAll = async (tx: StorageTransaction) => {
      if (!tx.workflowRuns?.queueMany) {
        throw new WorkflowValidationError("[Sixb] Workflow run storage cannot queue a batch.")
      }

      await tx.executions.createMany(runs.map((run) => run.execution))
      return tx.workflowRuns.queueMany({
        projectId: this.dependencies.id,
        runs: runs.map(({ input, request, execution }) => ({
          id: request.runId,
          executionId: execution.id,
          workflowId: input.workflow.id,
          input: request.snapshot,
          ...(request.concurrencyKey === undefined
            ? {}
            : { concurrencyKey: request.concurrencyKey }),
        })),
      })
    }
    const records = await runAdmissionTransaction(
      this.dependencies.storage,
      { joinsQueuedRun: false },
      queueAll
    )

    return new Map(
      runs.map((run, position) => {
        const record = records[position]
        if (!record) {
          throw new WorkflowRunError(`[Sixb] Workflow run '${run.request.runId}' was not queued.`)
        }
        return [
          run.index,
          {
            input: run.input,
            run: record,
            execution: run.execution,
            created: true,
          },
        ]
      })
    )
  }

  /** What `dispatch` admits for one automatic request: its run, as the trigger names it. */
  private automaticDispatch(input: AutomaticWorkflowRunDispatchInput): DispatchWorkflowRunInput {
    assertAutomaticDispatchInput(input)
    const workflow = this.dependencies.definitions.workflows.getById(input.workflowId)
    if (!workflow) {
      throw new WorkflowValidationError(`[Sixb] Unknown workflow '${input.workflowId}'`)
    }

    return {
      projectId: this.dependencies.id,
      workflow,
      valueTypesById: this.dependencies.definitions.ontology.getValueTypesById(),
      storage: this.dependencies.storage,
      events: this.dependencies.events,
      runId: input.runId,
      input: input.input,
      source: {
        type: "schedule",
        scheduleId: input.scheduleId,
        eventId: input.source.eventId,
        principal: SYSTEM_PRINCIPAL,
      },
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
    }
  }
}

/** A request of a batch that creates its run. */
interface BatchedWorkflowRun {
  readonly input: DispatchWorkflowRunInput
  readonly request: PreparedWorkflowRun
}

type QueuedWorkflowRun = Extract<PersistedWorkflowRun, { readonly created: true }> & {
  readonly input: DispatchWorkflowRunInput
}

/** Each in turn, as a batch dispatched alone goes. */
async function settleEach<TInput, TResult>(
  inputs: readonly TInput[],
  dispatch: (input: TInput) => Promise<TResult>
): Promise<PromiseSettledResult<TResult>[]> {
  const results: PromiseSettledResult<TResult>[] = []
  for (const input of inputs) results.push(await settle(() => dispatch(input)))
  return results
}

async function settle<T>(run: () => Promise<T>): Promise<PromiseSettledResult<T>> {
  try {
    return { status: "fulfilled", value: await run() }
  } catch (reason) {
    return { status: "rejected", reason }
  }
}

/**
 * Persist a workflow execution and its queued run, join a queued run of its key, or find what
 * already answers this request. The run is the work: a workflow worker claims it from its table.
 */
export async function dispatchWorkflowRun(
  input: DispatchWorkflowRunInput
): Promise<WorkflowRunRequestResult> {
  const request = prepareWorkflowRun(input)
  const persisted = await persistWorkflowRun(input, request)
  if ("joined" in persisted) return existingWorkflowRunResult(persisted.run)

  if (!persisted.created) {
    await input.validateExistingRun?.(persisted.run)
    return existingWorkflowRunResult(persisted.run)
  }
  return announceWorkflowRun(input, persisted)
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

  // A replayed run keeps the input it was accepted with; only a new run checks it.
  await assertNewWorkflowRunInput(input, request)

  const execution = await input.createExecution(`exec_${randomUUID()}`, request.runId)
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
          ...(request.concurrencyKey === undefined
            ? {}
            : { concurrencyKey: request.concurrencyKey }),
        })
        return { run, execution, created: true }
      }
    )
  } catch (error) {
    if (!(error instanceof WorkflowRunError)) throw error

    const raced = await answerRunId(input, workflowRuns, request)
    if (!raced) throw error
    return raced
  }
}

/** The users and artifacts a new run's input names: active, and the requester's to change. */
async function assertNewWorkflowRunInput(
  input: DispatchWorkflowRunInput,
  request: PreparedWorkflowRun
): Promise<void> {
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

async function announceWorkflowRun(
  input: DispatchWorkflowRunInput,
  persisted: Extract<PersistedWorkflowRun, { readonly created: true }>
): Promise<WorkflowRunRequestResult> {
  const queuedAt = queuedAtOf(persisted.run)

  await input.events.emit(
    {
      events: [
        {
          type: "workflow.run.queued",
          payload: {
            workflowId: persisted.run.workflowId,
            runId: persisted.run.id,
            queuedAt,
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
    queuedAt,
    created: true,
  }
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
    queuedAt: queuedAtOf(existing),
    created: false,
  }
}

function queuedAtOf(run: WorkflowRunRecord): string {
  return (run.queuedAt ?? run.startedAt).toISOString()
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
