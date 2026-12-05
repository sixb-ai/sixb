import { captureSixbFailure, withFailureMessage } from "../errors/internal"
import type { SixbFailure } from "../errors/types"
import type { DomainEventLog, EventsAppendInput } from "../events/service"
import type { Queues } from "../queues"
import type { ListLostRunsInput, Storage } from "../storage"
import {
  type ClaimableRun,
  isOrphanedRun,
  isStaleRun,
  isStaleSince,
  ORPHANED_RUN_AFTER_MS,
} from "../storage/run-claim"
import { cancelWorkflowChildren, cancelWorkflowRunWithWaits } from "../workflows/cancel"
import { wakeAfterWorkflowRunEnded } from "../workflows/children"
import { workflowResumeJob } from "../workflows/wake"
import { queuedJobId, recoverJobId } from "./job-ids"
import { type ProjectionRunRecovery, republishQueuedProjectionRuns } from "./lost-projection-runs"

/**
 * A job may still be on its way for this long: a queued run may be in its first publication, and a
 * run handed back has its job back in the queue.
 */
const JOB_ON_ITS_WAY_MS = 30_000
const DEFAULT_LIMIT = 100

/** Most runs of each primitive `countLostRuns` says it found. */
const COUNT_LIMIT = 1_000

const SOURCE = "SixbRunRecovery"
const LOST_WORKER = "Its worker was lost, and it was too old or too unclear to resume."
const STALE_WAKE = "It was due a week ago and never resumed: what it would do next is too late now."
const ORPHANED_CHILD = "The run that started it ended, so nothing waits for it any more."

function orphanedCause(run: LostRunCandidate): Error {
  return new Error(`[Sixb] Run '${run.id}' outlived the run that started it.`)
}

export interface RepublishLostRunsInput {
  readonly projectId: string
  readonly storage: Pick<
    Storage,
    "executions" | "syncRuns" | "pipelineRuns" | "workflowRuns" | "projectionRuns" | "transaction"
  >
  readonly queues: Pick<Queues, "pipelines" | "workflows" | "projections">
  readonly events: Pick<DomainEventLog, "emit">
  readonly now: Date
  /** Most runs of each primitive one call looks at, longest lost first. */
  readonly limit?: number
  /**
   * Each workflow's concurrency limit, by id, so a key's next run counts as lost while its key has
   * room under the limit. Without it, only once nothing of its key is in progress.
   */
  readonly workflowConcurrencyLimits?: ReadonlyMap<string, number>
  /** Brings back queued projection runs. Without it, only lapsed ones get a job. */
  readonly projections?: ProjectionRunRecovery
  /** Stops a backlog of queued projection runs, which no limit caps, between two of them. */
  readonly signal?: AbortSignal
}

interface RepublishLostRunsResult {
  /** Jobs published for runs that had none. */
  readonly republished: number
  /** Runs given up on, which end `cancelled`. */
  readonly settled: number
}

/** What the next `runs` pass would do with one primitive's lost runs. */
export interface LostRunCount {
  readonly primitive: "sync" | "pipeline" | "workflow"
  /** They get a job, and run: a workflow's side effects with them. Always 0 for syncs. */
  readonly goOn: number
  /** They end `cancelled`. */
  readonly end: number
}

interface LostRunCandidate extends ClaimableRun {
  readonly executionId: string
  readonly queuedAt?: Date
}

type LostRunFailure = SixbFailure<"runtime.cancelled">

/** What differs between the primitives this pass looks after. */
interface RunLane<TRun extends LostRunCandidate> {
  readonly primitive: LostRunCount["primitive"]
  listLost(input: Omit<ListLostRunsInput, "projectId">): Promise<readonly TRun[]>
  /** Absent where workers claim runs from their table: a lost run there is just ready. */
  enqueue?(jobs: readonly RecoveryJob[]): Promise<unknown>
  /** End what the run left running, its steps or its nodes. */
  cancelChildren?(run: TRun, failure: LostRunFailure): Promise<void>
  /** Waiting runs left past their wake time, oldest first: their resume job may be lost. */
  listDue?(input: { readonly dueBy: Date; readonly limit: number }): Promise<readonly TRun[]>
  /** When a due run became due, for the stale rule. */
  dueSince?(run: TRun): Date
  /** Ask again for the resume of each, under the one job id each run keeps. */
  wake?(runs: readonly TRun[]): Promise<unknown>
  /** End a run due so long ago it should not go on, with what it waits for. */
  cancelDue?(run: TRun, failure: LostRunFailure): Promise<EventsAppendInput["events"][number]>
  cancel(run: TRun, failure: LostRunFailure): Promise<EventsAppendInput["events"][number]>
  /** End what runs that ended left running: children a cancel did not reach. How many ended. */
  settleOrphans?(failure: (run: TRun) => LostRunFailure): Promise<number>
}

interface RecoveryJob {
  readonly id: string
  readonly runId: string
}

/**
 * What keeps a run from staying unfinished for good, for syncs, pipelines and workflows:
 *
 * - A queued run whose job never made it, or was lost with the queue, gets a job. A sync worker
 *   claims its runs from their table, so a sync run needs none: the next claim takes it.
 * - A running run whose lease lapsed, which covers one handed back, gets a job, or for a sync run
 *   is resumed by the next claim.
 * - A running run with no lease, from a version that held none, is given time to end on its old
 *   worker, then ends `cancelled`. A cancelled run does not count as having read its inputs, so
 *   the triggers that were waiting on it fire again.
 * - A run lost for a week ends `cancelled` too, whatever it was: nothing it was asked for should
 *   happen by surprise that late, least of all a workflow's side effects.
 * - A waiting workflow run past its wake time gets its resume job again, unless one is still
 *   waiting or running: that one keeps its place and its tries. Whatever made the run due recorded
 *   the time before asking for the job, so a lost job never strands it. A run due for a week ends
 *   `cancelled`, with what it waits for, as a lost run that old does.
 *
 * A delivery that finds the run held or finished does nothing, so this can be wrong about a job
 * being lost without doing harm. Projections have no older version to settle, and retry without a
 * cap, so a lost one only ever gets a job (see `republishQueuedProjectionRuns`).
 */
export async function republishLostRuns(
  input: RepublishLostRunsInput
): Promise<RepublishLostRunsResult> {
  const lanes = [
    recoverLane(input, syncLane(input)),
    recoverLane(input, pipelineLane(input)),
    recoverLane(input, workflowLane(input)),
    recoverProjections(input),
  ]

  // A lane that fails must not hold the others, and still has to reach the caller.
  const settled = await Promise.allSettled(lanes)

  const failed = settled.find((result) => result.status === "rejected")
  if (failed?.status === "rejected") throw failed.reason

  return settled.reduce<RepublishLostRunsResult>(
    (total, result) =>
      result.status === "fulfilled"
        ? {
            republished: total.republished + result.value.republished,
            settled: total.settled + result.value.settled,
          }
        : total,
    { republished: 0, settled: 0 }
  )
}

/** What the next pass would do, for someone about to start one. Nothing moves. */
export async function countLostRuns(
  input: Omit<RepublishLostRunsInput, "limit">
): Promise<readonly LostRunCount[]> {
  const counts = await Promise.all([
    countLane(input, syncLane(input)),
    countLane(input, pipelineLane(input)),
    countLane(input, workflowLane(input)),
  ])

  return counts.filter((count) => count !== null)
}

async function countLane<TRun extends LostRunCandidate>(
  input: Pick<RepublishLostRunsInput, "now">,
  lane: RunLane<TRun> | undefined
): Promise<LostRunCount | null> {
  if (!lane) return null

  const lost = await listLostRuns(input, lane, COUNT_LIMIT)
  const end = lost.filter((run) => isBeyondRecovery(run, input.now)).length
  const due = await listDueRuns(input, lane, COUNT_LIMIT)
  const stale = due.filter((run) => isStaleDue(lane, run, input.now)).length

  return {
    primitive: lane.primitive,
    goOn: (lane.enqueue ? lost.length - end : 0) + due.length - stale,
    end: end + stale,
  }
}

function listLostRuns<TRun extends LostRunCandidate>(
  { now }: Pick<RepublishLostRunsInput, "now">,
  lane: RunLane<TRun>,
  limit: number
): Promise<readonly TRun[]> {
  const jobOnItsWay = new Date(now.getTime() - JOB_ON_ITS_WAY_MS)

  return lane.listLost({
    queuedBefore: jobOnItsWay,
    lapsedBy: jobOnItsWay,
    orphanedBefore: new Date(now.getTime() - ORPHANED_RUN_AFTER_MS),
    limit,
  })
}

function listDueRuns<TRun extends LostRunCandidate>(
  { now }: Pick<RepublishLostRunsInput, "now">,
  lane: RunLane<TRun>,
  limit: number
): Promise<readonly TRun[]> {
  if (!lane.listDue) return Promise.resolve([])

  return lane.listDue({ dueBy: new Date(now.getTime() - JOB_ON_ITS_WAY_MS), limit })
}

function isStaleDue<TRun extends LostRunCandidate>(
  lane: RunLane<TRun>,
  run: TRun,
  now: Date
): boolean {
  const since = lane.dueSince?.(run)
  return since !== undefined && isStaleSince(since, now)
}

function isBeyondRecovery(run: LostRunCandidate, now: Date): boolean {
  return isOrphanedRun(run, now) || isStaleRun(run, now)
}

async function recoverLane<TRun extends LostRunCandidate>(
  input: RepublishLostRunsInput,
  lane: RunLane<TRun> | undefined
): Promise<RepublishLostRunsResult> {
  if (!lane) return { republished: 0, settled: 0 }

  const { now } = input
  const lost = await listLostRuns(input, lane, input.limit ?? DEFAULT_LIMIT)

  const beyondRecovery = lost.filter((run) => isBeyondRecovery(run, now))
  const failures: unknown[] = []

  // One run that cannot be ended must not keep the next pass from the others.
  for (const run of beyondRecovery) {
    await settleRun(input, lane, run).catch((error) => failures.push(error))
  }

  // A run of a lane with no jobs goes on without one: the next claim takes it.
  const goOn = lane.enqueue ? lost.filter((run) => !isBeyondRecovery(run, now)) : []
  if (lane.enqueue && goOn.length > 0) await lane.enqueue(goOn.map(recoveryJob))

  const due = await listDueRuns(input, lane, input.limit ?? DEFAULT_LIMIT)
  const staleDue = due.filter((run) => isStaleDue(lane, run, now))
  const wakes = due.filter((run) => !isStaleDue(lane, run, now))

  for (const run of staleDue) {
    await settleDueRun(input, lane, run).catch((error) => failures.push(error))
  }
  if (wakes.length > 0) await lane.wake?.(wakes)

  const orphans = await lane
    .settleOrphans?.((run) => runFailure(input, run, orphanedCause(run), ORPHANED_CHILD))
    .catch((error: unknown) => {
      failures.push(error)
      return 0
    })

  if (failures.length > 0) {
    throw new AggregateError(failures, "[Sixb] Could not end every run beyond recovery.")
  }

  return {
    republished: goOn.length + wakes.length,
    settled: beyondRecovery.length + staleDue.length + (orphans ?? 0) - failures.length,
  }
}

async function settleRun<TRun extends LostRunCandidate>(
  input: RepublishLostRunsInput,
  lane: RunLane<TRun>,
  run: TRun
): Promise<void> {
  const failure = lostWorkerFailure(input, run)

  await lane.cancelChildren?.(run, failure)
  const finished = await lane.cancel(run, failure)

  await input.events.emit(
    { events: [finished], correlationId: await readCorrelationId(input, run) },
    { source: SOURCE }
  )
}

async function settleDueRun<TRun extends LostRunCandidate>(
  input: RepublishLostRunsInput,
  lane: RunLane<TRun>,
  run: TRun
): Promise<void> {
  if (!lane.cancelDue) return

  const stale = new Error(`[Sixb] Run '${run.id}' was due a week ago and never resumed.`)
  const failure = runFailure(input, run, stale, STALE_WAKE)
  const finished = await lane.cancelDue(run, failure)

  await input.events.emit(
    { events: [finished], correlationId: await readCorrelationId(input, run) },
    { source: SOURCE }
  )
}

async function recoverProjections(input: RepublishLostRunsInput): Promise<RepublishLostRunsResult> {
  const { projectId, storage, queues, projections } = input
  const { projectionRuns } = storage
  if (!projectionRuns) return { republished: 0, settled: 0 }

  const jobOnItsWay = new Date(input.now.getTime() - JOB_ON_ITS_WAY_MS)

  const lapsed = await projectionRuns.listLapsed({
    projectId,
    lapsedBy: jobOnItsWay,
    limit: input.limit ?? DEFAULT_LIMIT,
  })

  const jobs = lapsed.map(recoveryJob)

  if (jobs.length > 0) {
    await queues.projections.enqueue({
      projectId,
      jobs: queueJobs("projection.run.requested", jobs),
    })
  }

  const queued = projections
    ? await republishQueuedProjectionRuns({
        projectId,
        projectionRuns,
        queuedBefore: jobOnItsWay,
        recovery: projections,
        signal: input.signal,
      })
    : 0

  return { republished: jobs.length + queued, settled: 0 }
}

/**
 * Neither job id a run was published under is safe to bring it back: a queued run's own job may be
 * settled, from before it was queued again, and so may a running run's. Each gets one that names
 * what it is waiting for, stable while it waits, so the next pass's job is absorbed by this one.
 */
function recoveryJob(run: LostRunCandidate): RecoveryJob {
  if (run.status !== "queued") return { id: recoverJobId(run.id, run.attempt), runId: run.id }

  const id = run.queuedAt ? queuedJobId(run.id, run.queuedAt) : run.id

  return { id, runId: run.id }
}

function queueJobs<TType extends string>(type: TType, jobs: readonly RecoveryJob[]) {
  return jobs.map(({ id, runId }) => ({ id, type, payload: { runId } }))
}

type LaneInput = Pick<
  RepublishLostRunsInput,
  "projectId" | "storage" | "queues" | "events" | "now" | "workflowConcurrencyLimits"
>

function syncLane({ projectId, storage }: LaneInput) {
  const runs = storage.syncRuns
  if (!runs) return undefined

  return {
    primitive: "sync",
    listLost: (filter) => runs.listLost({ ...filter, projectId }),

    async cancel(run, failure) {
      await runs.finish({ projectId, id: run.id, status: "cancelled", error: failure })

      return {
        type: "sync.run.finished",
        payload: {
          syncId: run.syncId,
          runId: run.id,
          ...(run.connectionId === undefined ? {} : { connectionId: run.connectionId }),
          status: "cancelled",
          datasetId: run.datasetId,
          error: failure,
        },
      }
    },
  } satisfies RunLane<NonNullable<Awaited<ReturnType<typeof runs.getById>>>>
}

function pipelineLane({ projectId, storage, queues }: LaneInput) {
  const runs = storage.pipelineRuns
  if (!runs) return undefined

  return {
    primitive: "pipeline",
    listLost: (filter) => runs.listLost({ ...filter, projectId }),

    enqueue: (jobs) =>
      queues.pipelines.enqueue({ projectId, jobs: queueJobs("pipeline.run.requested", jobs) }),

    async cancelChildren(run, failure) {
      const { steps } = await runs.listSteps({
        projectId,
        pipelineRunId: run.id,
        statuses: ["running"],
      })

      for (const step of steps) {
        await runs.finishStep({ projectId, id: step.id, status: "cancelled", error: failure })
      }
    },

    async cancel(run, failure) {
      await runs.finish({ projectId, id: run.id, status: "cancelled", error: failure })

      return {
        type: "pipeline.run.finished",
        payload: {
          pipelineId: run.pipelineId,
          runId: run.id,
          status: "cancelled",
          error: failure,
        },
      }
    },
  } satisfies RunLane<NonNullable<Awaited<ReturnType<typeof runs.getById>>>>
}

function workflowLane({
  projectId,
  storage,
  queues,
  events,
  now,
  workflowConcurrencyLimits,
}: LaneInput) {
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

    enqueue: (jobs) =>
      queues.workflows.enqueue({ projectId, jobs: queueJobs("workflow.run.requested", jobs) }),

    listDue: (filter) => runs.listDue({ ...filter, projectId }),

    dueSince: (run) => run.wait?.wakeAt ?? now,

    // A job still waiting or running keeps its place, its backoff and its tries.
    wake: (due) =>
      queues.workflows.enqueue({
        projectId,
        jobs: due.flatMap((run) => workflowResumeJob(run, "settled") ?? []),
      }),

    async cancelDue(run, failure) {
      const { run: cancelled } = await cancelWorkflowRunWithWaits(storage, {
        projectId,
        runId: run.id,
        cancelledAt: now,
        error: failure,
        agentError: () => failure,
      })
      await wakeAfterWorkflowRunEnded(queues.workflows, runs, cancelled)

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

    async cancelChildren(run, failure) {
      const { nodes } = await runs.nodes.list({
        projectId,
        workflowRunId: run.id,
        statuses: ["running"],
      })

      for (const node of nodes) {
        await runs.nodes.finish({ projectId, id: node.id, status: "cancelled", error: failure })
      }
    },

    async cancel(run, failure) {
      const finished = await runs.finish({
        projectId,
        id: run.id,
        status: "cancelled",
        error: failure,
      })
      await wakeAfterWorkflowRunEnded(queues.workflows, runs, finished)

      return {
        type: "workflow.run.finished",
        payload: {
          workflowId: run.workflowId,
          runId: run.id,
          status: "cancelled",
          finishedAt: (finished.finishedAt ?? now).toISOString(),
          error: failure,
          ...(run.parentRunId === undefined ? {} : { parentRunId: run.parentRunId }),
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
          budget: DEFAULT_LIMIT,
          queue: queues.workflows,
          events,
          source: SOURCE,
        })
        settled += cancelled.runs.length
      }

      return settled
    },
  } satisfies RunLane<NonNullable<Awaited<ReturnType<typeof runs.getById>>>>
}

function lostWorkerFailure(input: RepublishLostRunsInput, run: LostRunCandidate): LostRunFailure {
  return runFailure(input, run, new Error(`[Sixb] Run '${run.id}' lost its worker.`), LOST_WORKER)
}

function runFailure(
  input: RepublishLostRunsInput,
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
async function readCorrelationId(
  input: RepublishLostRunsInput,
  run: LostRunCandidate
): Promise<string> {
  const execution = await input.storage.executions
    .getById({ projectId: input.projectId, id: run.executionId })
    .catch(() => null)

  return execution?.correlationId ?? run.id
}
