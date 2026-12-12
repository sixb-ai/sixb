import { captureSixbFailure, withFailureMessage } from "../errors/internal"
import type { SixbFailure } from "../errors/types"
import type { DomainEventLog, EventsAppendInput } from "../events/service"
import type { ListLostRunsInput, LostRunBounds, Storage } from "../storage"
import { type ClaimableRun, ORPHANED_RUN_AFTER_MS, STALE_RUN_AFTER_MS } from "../storage/run-claim"
import {
  cancelWorkflowChildren,
  cancelWorkflowRunWithWaits,
  endWorkflowRunChildren,
} from "../workflows/cancel"

const DEFAULT_LIMIT = 100

/** Children ended per orphaned parent each pass: the batch a run's own cascade ends inline. */
const ORPHANS_BUDGET = 1000

/** Most runs of each primitive `countLostRuns` says it found. */
const COUNT_LIMIT = 1_000

const SOURCE = "SixbRunRecovery"
const LOST_WORKER = "Its worker was lost, and it was too old or too unclear to resume."
const STALE_WAKE = "It was due a week ago and never resumed: what it would do next is too late now."
const ORPHANED_CHILD = "The run that started it ended, so nothing waits for it any more."

function orphanedCause(run: LostRunCandidate): Error {
  return new Error(`[Sixb] Run '${run.id}' outlived the run that started it.`)
}

export interface EndLostRunsInput {
  readonly projectId: string
  readonly storage: Pick<
    Storage,
    "executions" | "syncRuns" | "pipelineRuns" | "workflowRuns" | "projectionRuns" | "transaction"
  >
  readonly events: Pick<DomainEventLog, "emit">
  readonly now: Date
  /** Most runs of each primitive one call looks at, longest lost first. */
  readonly limit?: number
  /**
   * Each workflow's concurrency limit, by id, so a key's next run counts as lost while its key has
   * room under the limit. Without it, only once nothing of its key is in progress.
   */
  readonly workflowConcurrencyLimits?: ReadonlyMap<string, number>
}

interface EndLostRunsResult {
  /** Runs that ended `cancelled`. */
  readonly ended: number
}

/** How many of one primitive's runs the next pass would end. */
export interface LostRunCount {
  readonly primitive: "sync" | "pipeline" | "workflow" | "projection"
  readonly end: number
}

interface LostRunCandidate extends ClaimableRun {
  readonly executionId: string
  readonly queuedAt?: Date
}

type LostRunFailure = SixbFailure<"runtime.cancelled">

type FinishedEvent = EventsAppendInput["events"][number]

/** What differs between the primitives this pass looks after. */
interface RunKind<TRun extends LostRunCandidate> {
  readonly primitive: LostRunCount["primitive"]
  /** Only the runs this pass ends: SQL decides, from the thresholds it is given. */
  listLost(input: Omit<ListLostRunsInput, "projectId">): Promise<readonly TRun[]>
  /** Waiting runs due since before `dueBy`, oldest first: a claim takes them, if one can. */
  listDue?(input: { readonly dueBy: Date; readonly limit: number }): Promise<readonly TRun[]>
  /** End a run due so long ago it should not go on, with what it waits for. */
  cancelDue?(run: TRun, failure: LostRunFailure): Promise<FinishedEvent>
  /**
   * Ends the run if it is still lost by `lost`, and says so with the event its primitive announces
   * an end with, if it has one. Null when a claim took the run since it was listed: it goes on.
   */
  cancel(
    run: TRun,
    failure: LostRunFailure,
    lost: LostRunBounds
  ): Promise<{ readonly finished?: FinishedEvent } | null>
  /** End what runs that ended left running: children a cancel did not reach. How many ended. */
  settleOrphans?(failure: (run: TRun) => LostRunFailure): Promise<number>
}

/**
 * The orchestrator's one sweeper for runs. Workers claim runs from their tables, so a queued run, a
 * running one whose lease lapsed and a waiting workflow run that is due need nothing: the next
 * claim takes them. This ends what no claim should take, all of it decided in SQL from two
 * thresholds:
 *
 * - A run lost for a week (queued, or with a lease that lapsed) ends `cancelled`, whatever it was:
 *   nothing it was asked for should happen by surprise that late, least of all a workflow's side
 *   effects. A waiting workflow run due for a week, which no worker of this version could resume,
 *   ends `cancelled` with what it waits for. A projection's queued runs end this way too. Its
 *   running ones are its claim's: ending one needs the token that releases what it staged.
 * - A running run with no lease, from a version that held none, is given time to end on its old
 *   worker, then ends `cancelled`.
 *
 * It also ends the children of a workflow run that ended before they did, which the run's own
 * cascade did not reach. A cancelled run does not count as having read its inputs, so the triggers
 * that were waiting on it fire again. Lapsed agent turns are the agent worker's: it ends them
 * `interrupted`.
 */
export async function endLostRuns(input: EndLostRunsInput): Promise<EndLostRunsResult> {
  const kinds = [
    endKind(input, syncRuns(input)),
    endKind(input, pipelineRuns(input)),
    endKind(input, workflowRuns(input)),
    endKind(input, projectionRuns(input)),
  ]

  // A kind that fails must not hold the others, and still has to reach the caller.
  const settled = await Promise.allSettled(kinds)

  const failed = settled.find((result) => result.status === "rejected")
  if (failed?.status === "rejected") throw failed.reason

  return settled.reduce<EndLostRunsResult>(
    (total, result) =>
      result.status === "fulfilled" ? { ended: total.ended + result.value.ended } : total,
    { ended: 0 }
  )
}

/** What the next pass would end, for someone about to start one. Nothing moves. */
export async function countLostRuns(
  input: Omit<EndLostRunsInput, "limit">
): Promise<readonly LostRunCount[]> {
  const counts = await Promise.all([
    countKind(input, syncRuns(input)),
    countKind(input, pipelineRuns(input)),
    countKind(input, workflowRuns(input)),
    countKind(input, projectionRuns(input)),
  ])

  return counts.filter((count) => count !== null)
}

async function countKind<TRun extends LostRunCandidate>(
  input: Pick<EndLostRunsInput, "now">,
  kind: RunKind<TRun> | undefined
): Promise<LostRunCount | null> {
  if (!kind) return null

  const lost = await kind.listLost({ ...lostRunBounds(input), limit: COUNT_LIMIT })
  const due = await listStaleDueRuns(input, kind, COUNT_LIMIT)

  return { primitive: kind.primitive, end: lost.length + due.length }
}

function lostRunBounds({ now }: Pick<EndLostRunsInput, "now">): LostRunBounds {
  const stale = new Date(now.getTime() - STALE_RUN_AFTER_MS)

  return {
    queuedBefore: stale,
    lapsedBy: stale,
    orphanedBefore: new Date(now.getTime() - ORPHANED_RUN_AFTER_MS),
  }
}

function listStaleDueRuns<TRun extends LostRunCandidate>(
  { now }: Pick<EndLostRunsInput, "now">,
  kind: RunKind<TRun>,
  limit: number
): Promise<readonly TRun[]> {
  if (!kind.listDue) return Promise.resolve([])

  return kind.listDue({ dueBy: new Date(now.getTime() - STALE_RUN_AFTER_MS), limit })
}

async function endKind<TRun extends LostRunCandidate>(
  input: EndLostRunsInput,
  kind: RunKind<TRun> | undefined
): Promise<EndLostRunsResult> {
  if (!kind) return { ended: 0 }

  const lost = lostRunBounds(input)
  const runs = await kind.listLost({ ...lost, limit: input.limit ?? DEFAULT_LIMIT })
  const failures: unknown[] = []
  let ended = 0

  // One run that cannot be ended must not keep the next pass from the others.
  for (const run of runs) {
    await endRun(input, kind, run, lost).then(
      (didEnd) => {
        if (didEnd) ended += 1
      },
      (error) => failures.push(error)
    )
  }

  const due = await listStaleDueRuns(input, kind, input.limit ?? DEFAULT_LIMIT)
  for (const run of due) {
    await endDueRun(input, kind, run).then(
      () => {
        ended += 1
      },
      (error) => failures.push(error)
    )
  }

  const orphans = await kind
    .settleOrphans?.((run) => runFailure(input, run, orphanedCause(run), ORPHANED_CHILD))
    .catch((error: unknown) => {
      failures.push(error)
      return 0
    })

  if (failures.length > 0) {
    throw new AggregateError(failures, "[Sixb] Could not end every lost run.")
  }

  return { ended: ended + (orphans ?? 0) }
}

async function endRun<TRun extends LostRunCandidate>(
  input: EndLostRunsInput,
  kind: RunKind<TRun>,
  run: TRun,
  lost: LostRunBounds
): Promise<boolean> {
  const failure = lostWorkerFailure(input, run)

  // Only if it is still lost: a claim may have taken it since it was listed. The store ends its
  // running steps or nodes in the same transaction, so a failure leaves the run lost for the next
  // pass.
  const end = await kind.cancel(run, failure, lost)
  if (!end) return false

  if (end.finished) {
    await input.events.emit(
      { events: [end.finished], correlationId: await readCorrelationId(input, run) },
      { source: SOURCE }
    )
  }

  return true
}

async function endDueRun<TRun extends LostRunCandidate>(
  input: EndLostRunsInput,
  kind: RunKind<TRun>,
  run: TRun
): Promise<void> {
  if (!kind.cancelDue) return

  const stale = new Error(`[Sixb] Run '${run.id}' was due a week ago and never resumed.`)
  const failure = runFailure(input, run, stale, STALE_WAKE)
  const finished = await kind.cancelDue(run, failure)

  await input.events.emit(
    { events: [finished], correlationId: await readCorrelationId(input, run) },
    { source: SOURCE }
  )
}

type KindInput = Pick<
  EndLostRunsInput,
  "projectId" | "storage" | "events" | "now" | "workflowConcurrencyLimits"
>

function syncRuns({ projectId, storage }: KindInput) {
  const runs = storage.syncRuns
  if (!runs) return undefined

  return {
    primitive: "sync",
    listLost: (filter) => runs.listLost({ ...filter, projectId }),

    async cancel(run, failure, lost) {
      const cancelled = await runs.cancelLost({ projectId, id: run.id, lost, error: failure })
      if (!cancelled) return null

      return {
        finished: {
          type: "sync.run.finished",
          payload: {
            syncId: run.syncId,
            runId: run.id,
            ...(run.connectionId === undefined ? {} : { connectionId: run.connectionId }),
            status: "cancelled",
            datasetId: run.datasetId,
            error: failure,
          },
        },
      }
    },
  } satisfies RunKind<NonNullable<Awaited<ReturnType<typeof runs.getById>>>>
}

function pipelineRuns({ projectId, storage }: KindInput) {
  const runs = storage.pipelineRuns
  if (!runs) return undefined

  return {
    primitive: "pipeline",
    listLost: (filter) => runs.listLost({ ...filter, projectId }),

    async cancel(run, failure, lost) {
      const cancelled = await runs.cancelLost({ projectId, id: run.id, lost, error: failure })
      if (!cancelled) return null

      return {
        finished: {
          type: "pipeline.run.finished",
          payload: {
            pipelineId: run.pipelineId,
            runId: run.id,
            status: "cancelled",
            error: failure,
          },
        },
      }
    },
  } satisfies RunKind<NonNullable<Awaited<ReturnType<typeof runs.getById>>>>
}

function workflowRuns({ projectId, storage, events, now, workflowConcurrencyLimits }: KindInput) {
  const runs = storage.workflowRuns
  if (!runs) return undefined

  return {
    primitive: "workflow",
    listLost: (filter) =>
      runs.listLost({
        ...filter,
        projectId,
        ...(workflowConcurrencyLimits ? { concurrencyLimits: workflowConcurrencyLimits } : {}),
      }),

    listDue: (filter) => runs.listDue({ ...filter, projectId }),

    async cancelDue(run, failure) {
      const { run: cancelled } = await cancelWorkflowRunWithWaits(storage, {
        projectId,
        runId: run.id,
        cancelledAt: now,
        error: failure,
        agentError: () => failure,
      })
      await endWorkflowRunChildren({ storage, events }, cancelled, { source: SOURCE })

      return {
        type: "workflow.run.finished",
        payload: {
          workflowId: run.workflowId,
          runId: run.id,
          status: "cancelled",
          finishedAt: (cancelled.finishedAt ?? now).toISOString(),
          error: failure,
          ...(run.parentRunId === undefined ? {} : { parentRunId: run.parentRunId }),
        },
      }
    },

    async cancel(run, failure, lost) {
      const finished = await runs.cancelLost({
        projectId,
        id: run.id,
        lost,
        error: failure,
        ...(workflowConcurrencyLimits ? { concurrencyLimits: workflowConcurrencyLimits } : {}),
      })
      if (!finished) return null

      await endWorkflowRunChildren({ storage, events }, finished, { source: SOURCE })

      return {
        finished: {
          type: "workflow.run.finished",
          payload: {
            workflowId: run.workflowId,
            runId: run.id,
            status: "cancelled",
            finishedAt: (finished.finishedAt ?? now).toISOString(),
            error: failure,
            ...(run.parentRunId === undefined ? {} : { parentRunId: run.parentRunId }),
          },
        },
      }
    },

    // A parent that ended before it could cancel its children: each orphan's parent is cascaded.
    async settleOrphans(failure) {
      const orphans = await runs.children.listOrphaned({ projectId, limit: DEFAULT_LIMIT })
      const parents = new Map(orphans.map((orphan) => [orphan.parentRunId, orphan]))

      let settled = 0
      for (const [parentRunId, orphan] of parents) {
        if (parentRunId === undefined) continue

        const error = failure(orphan)
        const cancelled = await cancelWorkflowChildren(storage, {
          projectId,
          parentRunId,
          cancelledAt: now,
          error,
          agentError: () => error,
          budget: ORPHANS_BUDGET,
          events,
          source: SOURCE,
        })
        settled += cancelled.runs.length
      }

      return settled
    },
  } satisfies RunKind<NonNullable<Awaited<ReturnType<typeof runs.getById>>>>
}

/** A projection announces no run's end. */
function projectionRuns({ projectId, storage }: KindInput) {
  const runs = storage.projectionRuns
  if (!runs) return undefined

  return {
    primitive: "projection",
    listLost: ({ queuedBefore, limit }) => runs.listQueued({ projectId, queuedBefore, limit }),

    async cancel(run, failure) {
      const cancelled = await runs.cancelQueued({ projectId, id: run.id, error: failure })
      return cancelled && {}
    },
  } satisfies RunKind<NonNullable<Awaited<ReturnType<typeof runs.getById>>>>
}

function lostWorkerFailure(input: EndLostRunsInput, run: LostRunCandidate): LostRunFailure {
  return runFailure(input, run, new Error(`[Sixb] Run '${run.id}' lost its worker.`), LOST_WORKER)
}

function runFailure(
  input: EndLostRunsInput,
  run: LostRunCandidate,
  cause: Error,
  explanation: string
): LostRunFailure {
  const lost = withFailureMessage(cause, explanation)

  return captureSixbFailure(lost, {
    allowedCodes: ["runtime.cancelled"],
    defaultCode: "runtime.cancelled",
    details: { runId: run.id },
    at: input.now,
  })
}

/** Its execution ties its events together. A run may have lost even that: its id then does. */
async function readCorrelationId(input: EndLostRunsInput, run: LostRunCandidate): Promise<string> {
  const execution = await input.storage.executions
    .getById({ projectId: input.projectId, id: run.executionId })
    .catch(() => null)

  return execution?.correlationId ?? run.id
}
