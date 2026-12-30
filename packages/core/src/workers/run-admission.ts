import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type {
  CreateExecutionInput,
  ExecutionRecord,
  RequestedRun,
  RunJoinRecord,
  RunJoinStorage,
  Storage,
  StorageTransaction,
} from "../storage"
import { STALE_RUN_AFTER_MS } from "../storage/run-claim"

/** A durable run that waits for a worker: the part of a run admission reads. */
export interface QueuedRun {
  readonly id: string
  readonly executionId: string
  readonly queuedAt: Date
}

/** The run store admission reads and writes. */
export interface AdmissionRunStore<TRun extends QueuedRun> {
  getById(params: { projectId: string; id: string }): Promise<TRun | null>
  /** What a run id names: its run, or the join a request recorded under it. */
  getRequested(params: { projectId: string; id: string }): Promise<RequestedRun<TRun>>
  /** In a transaction, holds the run id until the transaction ends. */
  lockRunId(params: { projectId: string; id: string }): Promise<void>
  /**
   * The oldest run of this definition queued after `queuedAfter` that has not started, whatever
   * its request. In a transaction, also holds the definition's key until the transaction ends.
   */
  oldestQueued(params: { readonly queuedAfter: Date }): Promise<TRun | null>
  readonly joins: RunJoinStorage
  queue(run: {
    readonly id: string
    readonly executionId: string
    readonly queuedAt: Date
  }): Promise<TRun>
}

export type RunDispatchProvenance =
  | { readonly type: "schedule" | "event"; readonly eventId: string }
  | { readonly type: "datasetVersion"; readonly datasetId: string; readonly versionId: string }

/** What a run is found and recorded in: a storage, or one transaction of it. */
export type RunStores = Omit<Storage, "events" | "logs">

/** What a primitive supplies to admission: everything else about it is shared. */
export interface RunAdmissionPrimitive<TRun extends QueuedRun> {
  /** Capitalized, as error messages name it. */
  readonly label: string

  /** The primitive's runs, in this storage or in one transaction of it. */
  store(storage: RunStores): AdmissionRunStore<TRun>
  /** A run of this definition, with this same request, could serve as this one. */
  matches(run: TRun): boolean

  /** Says a run record cannot serve this request. */
  readonly RunError: new (
    message: string
  ) => Error
  /** Says the request itself is malformed. */
  readonly RequestError: new (
    message: string
  ) => Error
}

export interface AdmitRunInput<TRun extends QueuedRun> {
  readonly primitive: RunAdmissionPrimitive<TRun>
  readonly projectId: string
  readonly storage: Storage
  readonly runId?: string
  readonly createExecution: (executionId: string, runId: string) => Promise<CreateExecutionInput>
  readonly validateExistingRun?: (run: TRun, storage: RunStores) => Promise<void>
  /** The same, for a join an earlier delivery of this request recorded under its run id. */
  readonly validateExistingJoin?: (join: RunJoinRecord) => void
  /**
   * Return a matching run that has not started yet instead of queueing another one. The join is
   * recorded under this request's run id, which answers with the joined run from then on.
   */
  readonly joinQueuedRun?: boolean
  /** A trigger, not a caller. A run it names may differ from its request (see `assertReusable`). */
  readonly automatic?: boolean
}

/** The run that answers a request, and whether this request created it. */
export interface AdmittedRun<TRun> {
  readonly run: TRun
  readonly created: boolean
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
 *
 * Either way it is short: the locks it waits for are held for a few statements, by another
 * admission or, for a turn, by what else writes its conversation.
 * One held for longer fails it as unavailable storage, for its caller to ask again, rather than
 * holding up every other admission of the process.
 */
export function runAdmissionTransaction<T>(
  storage: Storage,
  options: { readonly joinsQueuedRun: boolean },
  run: (tx: StorageTransaction) => Promise<T>
): Promise<T> {
  if (!options.joinsQueuedRun) return storage.transaction(run, { short: true })

  return storage.transaction(run, { isolation: "readCommitted", short: true })
}

/**
 * Persist an execution and a queued run, or find the run that already answers this request. The run
 * is the work: a worker claims it from its table.
 */
export async function admitRun<TRun extends QueuedRun>(
  input: AdmitRunInput<TRun>
): Promise<AdmittedRun<TRun>> {
  const { primitive } = input
  const runId = createRunId(input)
  const store = primitive.store(input.storage)

  const existing = await findRequestedRun(input, store, input.storage, runId)
  if (existing) return { run: existing, created: false }

  const execution = await input.createExecution(`exec_${randomUUID()}`, runId)
  const queuedAt = new Date()

  try {
    return await runAdmissionTransaction(
      input.storage,
      { joinsQueuedRun: input.joinQueuedRun === true },
      (tx) => admitInTransaction(input, tx, runId, execution, queuedAt)
    )
  } catch (error) {
    if (!(error instanceof primitive.RunError)) throw error

    const raced = await findRequestedRun(input, store, input.storage, runId)
    if (!raced) throw error

    return { run: raced, created: false }
  }
}

async function admitInTransaction<TRun extends QueuedRun>(
  input: AdmitRunInput<TRun>,
  tx: StorageTransaction,
  runId: string,
  execution: CreateExecutionInput,
  queuedAt: Date
): Promise<AdmittedRun<TRun>> {
  const store = input.primitive.store(tx)

  // The same run id, asked for twice at once by requests that may join: the second waits here,
  // then finds what the first recorded, its run or its join. Without it, the second would join the
  // run the first queued under that very id. A request that never joins needs no lock: the run's
  // primary key decides between two of them.
  if (input.joinQueuedRun) await store.lockRunId({ projectId: input.projectId, id: runId })

  const raced = await findRequestedRun(input, store, tx, runId)
  if (raced) return { run: raced, created: false }

  if (input.joinQueuedRun) {
    // Holds the key until this commit: a request that finds nothing queues the run the next one
    // joins. A run queued too long ago is the sweeper's to end, and no claim starts it: joined, it
    // would answer this request for good and never run.
    const waiting = await store.oldestQueued({
      queuedAfter: new Date(queuedAt.getTime() - STALE_RUN_AFTER_MS),
    })
    if (waiting && input.primitive.matches(waiting)) {
      await store.joins.record({
        projectId: input.projectId,
        runId,
        joinedRunId: waiting.id,
        ...(execution.requestedBy === undefined ? {} : { requestedBy: execution.requestedBy }),
        source: execution.source,
        correlationId: execution.correlationId,
      })

      return { run: waiting, created: false }
    }
  }

  await tx.executions.create(execution)
  const run = await store.queue({ id: runId, executionId: execution.id, queuedAt })
  return { run, created: true }
}

/**
 * What already answers this run id, checked against the request: the run of that id, or the run a
 * request of that id joined. A join answers as the run of its id would, however long ago the
 * joined run ended, so a trigger replayed after a restart queues nothing new.
 */
async function findRequestedRun<TRun extends QueuedRun>(
  input: AdmitRunInput<TRun>,
  store: AdmissionRunStore<TRun>,
  storage: RunStores,
  runId: string
): Promise<TRun | null> {
  const requested = await store.getRequested({ projectId: input.projectId, id: runId })

  if (requested.run) {
    assertReusable(input, runId, requested.run)
    await input.validateExistingRun?.(requested.run, storage)
    return requested.run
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
  return run
}

/**
 * A request that names an existing run must ask for that same run. A trigger does not have to: the
 * orchestrator replays retained events whenever it restarts, and a deploy in between may change
 * the definition. The run the trigger's id names has already answered it, and the worker fails one
 * that has not started and no longer matches its definition. Rejecting the trigger instead would
 * hold every later event of its type behind it.
 */
function assertReusable<TRun extends QueuedRun>(
  input: AdmitRunInput<TRun>,
  runId: string,
  run: TRun
): void {
  if (!input.automatic && !input.primitive.matches(run)) {
    throw new input.primitive.RunError(
      `[Sixb] ${input.primitive.label} run '${runId}' already exists with a different request payload.`
    )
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

function createRunId<TRun extends QueuedRun>(input: AdmitRunInput<TRun>): string {
  if (input.runId === undefined) return `run_${randomUUID()}`

  if (!input.runId.trim()) {
    throw new input.primitive.RequestError(
      `[Sixb] ${input.primitive.label} run id must not be empty`
    )
  }

  return input.runId
}
