import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { createSixbError, type SixbCodedError } from "../errors/internal"
import type {
  CreateExecutionInput,
  ExecutionRecord,
  RequestedRun,
  RunJoinRecord,
  RunJoinStorage,
  Storage,
} from "../storage"
import { joinJobId, queuedJobId } from "./job-ids"

/** A durable run that waits for a worker: the part of a Sync or Pipeline run dispatch reads. */
export interface QueuedRun {
  readonly id: string
  readonly executionId: string
  readonly status: string
  readonly queuedAt: Date
  readonly error?: { readonly code: string; readonly retryable: boolean }
}

export interface QueuedRunStore<TRun extends QueuedRun> {
  getById(params: { projectId: string; id: string }): Promise<TRun | null>
  /** What a run id names: its run, or the join a request recorded under it. */
  getRequested(params: { projectId: string; id: string }): Promise<RequestedRun<TRun>>
  /** In a transaction, holds the run id until the transaction ends. */
  lockRunId(params: { projectId: string; id: string }): Promise<void>
  /**
   * The oldest run of this definition that has not started, whatever its request. In a
   * transaction, also holds the definition's key until the transaction ends.
   */
  oldestQueued(): Promise<TRun | null>
  readonly joins: RunJoinStorage
  queue(run: {
    readonly id: string
    readonly executionId: string
    readonly queuedAt: Date
  }): Promise<TRun>
  /** Queue again a run whose job could not be published. */
  requeue(run: TRun, queuedAt: Date): Promise<TRun>
}

export type RunDispatchProvenance =
  | { readonly type: "schedule" | "event"; readonly eventId: string }
  | { readonly type: "datasetVersion"; readonly datasetId: string; readonly versionId: string }

/** What a primitive supplies to run dispatch: everything else about admission is shared. */
export interface QueuedRunPrimitive<TRun extends QueuedRun, TResult> {
  /** Capitalized, as error messages name it. */
  readonly label: string
  /** Details that identify the primitive in a failure, beside the run id. */
  failureDetails(run: TRun): Readonly<Record<string, string>>

  /** The primitive's runs, in this storage or in one transaction of it. */
  store(storage: Storage): QueuedRunStore<TRun>
  /** A run of this definition, with this same request, could serve as this one. */
  matches(run: TRun): boolean

  enqueue(job: {
    readonly id: string
    readonly runId: string
    readonly metadata?: Readonly<Record<string, string>>
  }): Promise<{ readonly id: string } | undefined>
  /** Record and report that the run's job could not be published. */
  failPublication(run: TRun, failure: SixbCodedError, cause: unknown, at: Date): Promise<void>

  result(run: TRun, publication?: RunPublication): TResult

  /** Says a run record cannot serve this request. */
  readonly RunError: new (
    message: string
  ) => Error
  /** Says the request itself is malformed. */
  readonly RequestError: new (
    message: string
  ) => Error
}

export interface RunPublication {
  readonly queuedAt: Date
  readonly jobId: string
  readonly created: boolean
}

export interface DispatchQueuedRunInput<TRun extends QueuedRun, TResult> {
  readonly primitive: QueuedRunPrimitive<TRun, TResult>
  readonly projectId: string
  readonly storage: Storage
  readonly runId?: string
  readonly metadata?: Readonly<Record<string, string>>
  readonly createExecution: (executionId: string, runId: string) => Promise<CreateExecutionInput>
  readonly validateExistingRun?: (run: TRun, storage: Storage) => Promise<void>
  /** The same, for a join an earlier delivery of this request recorded under its run id. */
  readonly validateExistingJoin?: (join: RunJoinRecord) => void
  /**
   * Return a matching run that has not started yet instead of queueing another one. The join is
   * recorded under this request's run id, which answers with the joined run from then on.
   */
  readonly joinQueuedRun?: boolean
  /**
   * A trigger, not a caller. It republishes a queued run it finds, and leaves its publication
   * uncertain: its consumer retains the batch and retries, where a caller is told it failed.
   */
  readonly automatic?: boolean
}

/** A run that already answers the request: its own, or the one it joined before. */
interface FoundRun<TRun extends QueuedRun> {
  readonly run: TRun
  /** The join recorded under the request's run id, when the request joined `run`. */
  readonly join?: RunJoinRecord
}

type PersistedRun<TRun extends QueuedRun> =
  | ({ readonly publish: false } & FoundRun<TRun>)
  | {
      readonly publish: true
      readonly run: TRun
      readonly queuedAt: Date
      readonly created: boolean
      /** Defaults to the run id. A trigger that joins a run publishes its own job for it. */
      readonly jobId?: string
    }

/**
 * Run the transaction that admits a run: it creates the run's execution and its queued run, or
 * finds the run that already answers the request.
 *
 * A request that names its run needs only the default isolation. The run table's primary key
 * decides between two requests for one id: the second insert waits for the first, then fails, and
 * its transaction rolls back with its execution. Do not raise it to SERIALIZABLE. There, reading
 * an absent id locks the B-tree page the id would sit on, so requests for neighbouring ids, which
 * share that page, abort each other: about five attempts per run with ten callers.
 *
 * A request that joins a queued run reads the oldest one before it inserts, and no key protects
 * that read. It holds locks instead: its run id (`lockRunId`), then the key of the runs it may join
 * (`oldestQueued`), so requests that could join one run are admitted one at a time and nothing is
 * aborted. Syncs, pipelines and workflows that join all admit this way. That transaction runs at
 * READ COMMITTED, asked for explicitly: each read after a lock must see what the request before it
 * committed, which a snapshot taken at the first statement, on a server defaulting to REPEATABLE
 * READ, would hide.
 */
export function runAdmissionTransaction<T>(
  storage: Storage,
  options: { readonly joinsQueuedRun: boolean },
  run: (tx: Storage) => Promise<T>
): Promise<T> {
  if (!options.joinsQueuedRun) return storage.transaction(run)

  return storage.transaction(run, { isolation: "readCommitted" })
}

/** Persist an execution and a queued run before publishing the run's queue job. */
export async function dispatchQueuedRun<TRun extends QueuedRun, TResult>(
  input: DispatchQueuedRunInput<TRun, TResult>
): Promise<TResult> {
  const runId = createRunId(input)

  let persisted = await persistRun(input, runId)
  if (!persisted.publish && input.automatic && persisted.run.status === "queued") {
    persisted = await reuseRun(input, persisted)
  }

  if (!persisted.publish) return input.primitive.result(persisted.run)
  return publishRun(input, persisted)
}

async function persistRun<TRun extends QueuedRun, TResult>(
  input: DispatchQueuedRunInput<TRun, TResult>,
  runId: string
): Promise<PersistedRun<TRun>> {
  const { primitive } = input

  const store = primitive.store(input.storage)

  const existing = await findRequestedRun(input, store, input.storage, runId)
  if (existing) return reuseRun(input, existing)

  const execution = await input.createExecution(`exec_${randomUUID()}`, runId)
  const queuedAt = new Date()

  try {
    return await runAdmissionTransaction(
      input.storage,
      { joinsQueuedRun: input.joinQueuedRun === true },
      (tx) => persistRunInTransaction(input, tx, runId, execution, queuedAt)
    )
  } catch (error) {
    if (!(error instanceof primitive.RunError)) throw error

    const raced = await findRequestedRun(input, store, input.storage, runId)
    if (!raced) throw error

    return { publish: false, ...raced }
  }
}

async function persistRunInTransaction<TRun extends QueuedRun, TResult>(
  input: DispatchQueuedRunInput<TRun, TResult>,
  tx: Storage,
  runId: string,
  execution: CreateExecutionInput,
  queuedAt: Date
): Promise<PersistedRun<TRun>> {
  const store = input.primitive.store(tx)

  // The same run id, asked for twice at once by requests that may join: the second waits here,
  // then finds what the first recorded, its run or its join. Without it, the second would join the
  // run the first queued under that very id. A request that never joins needs no lock: the run's
  // primary key decides between two of them.
  if (input.joinQueuedRun) await store.lockRunId({ projectId: input.projectId, id: runId })

  const raced = await findRequestedRun(input, store, tx, runId)
  if (raced) return { publish: false, ...raced }

  if (input.joinQueuedRun) {
    // Holds the key until this commit: a request that finds nothing queues the run the next one
    // joins.
    const waiting = await store.oldestQueued()
    if (waiting && input.primitive.matches(waiting)) {
      await store.joins.record({
        projectId: input.projectId,
        runId,
        joinedRunId: waiting.id,
        ...(execution.requestedBy === undefined ? {} : { requestedBy: execution.requestedBy }),
        source: execution.source,
        correlationId: execution.correlationId,
      })

      return {
        publish: true,
        run: waiting,
        queuedAt: waiting.queuedAt,
        created: false,
        // The run's own job may be gone, so a joining trigger brings one that can start the run.
        jobId: joinJobId(waiting.id),
      }
    }
  }

  await tx.executions.create(execution)
  const run = await store.queue({ id: runId, executionId: execution.id, queuedAt })
  return { publish: true, run, queuedAt, created: true }
}

/**
 * What already answers this run id, checked against the request: the run of that id, or the run a
 * request of that id joined. A join answers as the run of its id would, however long ago the
 * joined run ended, so a trigger replayed after a restart queues nothing new.
 */
async function findRequestedRun<TRun extends QueuedRun, TResult>(
  input: DispatchQueuedRunInput<TRun, TResult>,
  store: QueuedRunStore<TRun>,
  storage: Storage,
  runId: string
): Promise<FoundRun<TRun> | null> {
  const requested = await store.getRequested({ projectId: input.projectId, id: runId })

  if (requested.run) {
    assertReusable(input, runId, requested.run)
    await input.validateExistingRun?.(requested.run, storage)
    return { run: requested.run }
  }

  if (!requested.join) return null

  const { join } = requested
  const run = await store.getById({ projectId: input.projectId, id: join.joinedRunId })
  if (!run) {
    throw new input.primitive.RunError(
      `[Sixb] ${input.primitive.label} run '${runId}' joined run '${join.joinedRunId}', which is gone.`
    )
  }

  // The joined run carries this request's payload: a join only happens when it matches.
  assertReusable(input, runId, run)
  input.validateExistingJoin?.(join)
  return { run, join }
}

/**
 * A run found for the request. A trigger republishes it while it waits to start, under the job id
 * it published first: the run's own, or the join's. A caller gets it back, unless its publication
 * failed in a way worth retrying: the run is then queued again, under a job id of its own, since
 * the ids published before may be settled already.
 */
async function reuseRun<TRun extends QueuedRun, TResult>(
  input: DispatchQueuedRunInput<TRun, TResult>,
  found: FoundRun<TRun>
): Promise<PersistedRun<TRun>> {
  const { run: existing, join } = found
  const jobId = join ? { jobId: joinJobId(existing.id) } : {}

  if (input.automatic && existing.status === "queued") {
    await requireExecution(input, existing)
    return { publish: true, run: existing, queuedAt: existing.queuedAt, created: false, ...jobId }
  }

  if (
    existing.status !== "failed" ||
    existing.error?.code !== "queue.enqueue_failed" ||
    !existing.error.retryable
  ) {
    return { publish: false, ...found }
  }

  await requireExecution(input, existing)

  const queuedAt = new Date()
  const run = await input.primitive.store(input.storage).requeue(existing, queuedAt)
  return { publish: true, run, queuedAt, created: false, jobId: queuedJobId(run.id, queuedAt) }
}

/**
 * A request that names an existing run must ask for that same run. A trigger does not have to: the
 * orchestrator replays retained events whenever it restarts, and a deploy in between may change
 * the definition. The run the trigger's id names has already answered it, and the worker fails one
 * that has not started and no longer matches its definition. Rejecting the trigger instead would
 * hold every later event of its type behind it.
 */
function assertReusable<TRun extends QueuedRun, TResult>(
  input: DispatchQueuedRunInput<TRun, TResult>,
  runId: string,
  run: TRun
): void {
  if (!input.automatic && !input.primitive.matches(run)) {
    throw new input.primitive.RunError(
      `[Sixb] ${input.primitive.label} run '${runId}' already exists with a different request payload.`
    )
  }
}

async function requireExecution<TRun extends QueuedRun, TResult>(
  input: DispatchQueuedRunInput<TRun, TResult>,
  run: TRun
): Promise<void> {
  const execution = await input.storage.executions.getById({
    projectId: input.projectId,
    id: run.executionId,
  })
  if (!execution) {
    throw new input.primitive.RunError(
      `[Sixb] Execution '${run.executionId}' for ${input.primitive.label} run '${run.id}' was not found.`
    )
  }
}

async function publishRun<TRun extends QueuedRun, TResult>(
  input: DispatchQueuedRunInput<TRun, TResult>,
  persisted: Extract<PersistedRun<TRun>, { readonly publish: true }>
): Promise<TResult> {
  const { primitive } = input
  const jobId = persisted.jobId ?? persisted.run.id

  try {
    const job = await primitive.enqueue({
      id: jobId,
      runId: persisted.run.id,
      ...(input.metadata === undefined ? {} : { metadata: input.metadata }),
    })
    if (!job || job.id !== jobId) {
      throw new primitive.RunError(
        `[Sixb] Queue did not acknowledge ${primitive.label} run '${persisted.run.id}'.`
      )
    }

    return primitive.result(persisted.run, {
      queuedAt: persisted.queuedAt,
      jobId: job.id,
      created: persisted.created,
    })
  } catch (error) {
    // Automatic consumers retain the batch and retry. Keep uncertain delivery queued:
    // a lost reply does not prove that the queue rejected the job.
    if (input.automatic) throw error

    await primitive.failPublication(
      persisted.run,
      createSixbError(
        "queue.enqueue_failed",
        `[Sixb] Could not enqueue ${primitive.label} run '${persisted.run.id}'.`,
        {
          cause: error,
          details: {
            ...primitive.failureDetails(persisted.run),
            runId: persisted.run.id,
            phase: "enqueue",
          },
        }
      ),
      error,
      new Date()
    )
    throw error
  }
}

/** Who asked for a run and through what: as its execution records it, or a join does. */
type RunRequestProvenance = Pick<ExecutionRecord, "source" | "correlationId" | "requestedBy">

/**
 * Whether an execution is the one this automatic trigger would have created for its run, or a join
 * the one it would have recorded.
 */
export function hasAutomaticRunProvenance(
  requested: RunRequestProvenance | null,
  input: { readonly source: RunDispatchProvenance; readonly correlationId: string }
): boolean {
  return (
    requested !== null &&
    isDeepStrictEqual(requested.source, input.source) &&
    requested.correlationId === input.correlationId &&
    requested.requestedBy === undefined
  )
}

function createRunId<TRun extends QueuedRun, TResult>(
  input: DispatchQueuedRunInput<TRun, TResult>
): string {
  if (input.runId === undefined) return `run_${randomUUID()}`

  if (!input.runId.trim()) {
    throw new input.primitive.RequestError(
      `[Sixb] ${input.primitive.label} run id must not be empty`
    )
  }

  return input.runId
}
