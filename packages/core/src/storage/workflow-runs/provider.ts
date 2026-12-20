import { agentServiceAccountId } from "../../agents/authority"
import type { ExecutionStorage } from "../executions"
import { findAgentRunExecution, findPrimitiveRunExecution } from "../executions/run-link"
import {
  isDueRun,
  planRunClaim,
  type RunExecution,
  STALE_RUN_AFTER_MS,
  selectLostRuns,
  type TakeRunPlan,
} from "../run-claim"
import { WorkflowRunError } from "./errors"
import type {
  ClaimNextWorkflowRunInput,
  ListLostWorkflowRunsInput,
  LostWorkflowRunRecord,
  QueueWorkflowChildRunsInput,
  WorkflowChildRunCounts,
  WorkflowNodeRunRecord,
  WorkflowRunRecord,
} from "./types"
import { isKnownWaitReason } from "./wait"

/** A claim of one run `claimNext` locked, under the execution the claim makes. */
export interface WorkflowRunClaimInput extends ClaimNextWorkflowRunInput {
  readonly id: string
  readonly execution: RunExecution
  readonly claimedAt: Date
}

/** Whether a claim takes a workflow run, and the shape it records when it starts the run. */
export type WorkflowRunClaimPlan =
  | (TakeRunPlan & { readonly definitionHash?: string })
  | { readonly take: false }

/**
 * The limit a claim holds a run to: only a queued run requested under a key, of a workflow that
 * still declares a limit. A store reads the runs ahead of it, under the key's lock, only then.
 */
export function workflowRunConcurrencyLimit(
  run: WorkflowRunRecord,
  input: Pick<ClaimNextWorkflowRunInput, "concurrencyLimits">
): number | undefined {
  if (run.status !== "queued" || run.concurrencyKey === undefined) return undefined
  if (!isInLine(run)) return undefined

  return input.concurrencyLimits?.get(run.workflowId)
}

/**
 * When a run with a key is queued, after `last`, the latest time its key has a run queued at. Two
 * runs of a key never share a millisecond, which would leave their ids to order them.
 */
export function queuedAfter(last: Date | undefined): Date {
  const now = Date.now()
  return new Date(last === undefined ? now : Math.max(now, last.getTime() + 1))
}

/**
 * Whether a queued run is in line for its key. A `.forEach()` child is only once its node admitted
 * it: until then it cannot start, so it holds no place behind the key's runs, and none behind it.
 */
export function isInLine(run: Pick<WorkflowRunRecord, "siblingLimit" | "admittedAt">): boolean {
  return run.siblingLimit === undefined || run.admittedAt !== undefined
}

/**
 * Whether a claim leaves a queued child as it is: its parent has ended, so it never starts, or its
 * node has not admitted it yet, and a claim takes it once it does.
 */
export function isChildHeldBack(
  run: Pick<WorkflowRunRecord, "status" | "parentRunId" | "siblingLimit" | "admittedAt">,
  parent: Pick<WorkflowRunRecord, "status"> | null | undefined
): boolean {
  if (run.status !== "queued" || run.parentRunId === undefined) return false
  if (!isInLine(run)) return true

  return parent?.status !== "running" && parent?.status !== "waiting"
}

/**
 * `planRunClaim`, and then the workflow: a run of a workflow the worker doesn't define stays as it
 * is, for a worker that does.
 *
 * `ahead` are the runs of the run's key, read under the key's lock, that come before it: in
 * progress first, then queued before it, at most `limit` of them. With `limit` of them, the run
 * waits, oldest requested first.
 */
export function planWorkflowRunClaim(
  run: WorkflowRunRecord,
  input: WorkflowRunClaimInput,
  ahead: readonly WorkflowRunRecord[] = [],
  parent?: Pick<WorkflowRunRecord, "status"> | null
): WorkflowRunClaimPlan {
  const plan = planRunClaim(run, input)
  if (!plan.take) return plan

  const definitionHash = input.definitionHashes.get(run.workflowId)
  if (definitionHash === undefined) return { take: false }

  // A run taken back is checked against the shape first, and records it only once it passes.
  if (plan.outcome !== "started") return plan

  if (isChildHeldBack(run, parent)) return { take: false }

  const limit = workflowRunConcurrencyLimit(run, input)
  if (limit !== undefined && ahead.length > 0 && ahead.length >= limit) return { take: false }

  // A retried run goes on from what it ran: the worker records the shape once it checked that the
  // run still fits it, as for a run it takes back, so a run that doesn't keeps the one it ran on.
  if (run.currentNodeIndex !== undefined) return plan

  return { ...plan, definitionHash }
}

/**
 * Since when a run has been ready for `claimNext`, on the store's clock, or `undefined` while it is
 * not: a queued run in line from when it was requested, a running one from when its lease ended,
 * and a waiting one this version knows how to resume from when it became due, once no lease holds
 * it. A hand-back holds any of them back until `availableAt`. Whether a queued run's parent and
 * key let it start is read under its lock (`planWorkflowRunClaim`). Stores that query say the same
 * in SQL, and claim the earliest first.
 *
 * A run the sweeper ends is never ready: one lost for `STALE_RUN_AFTER_MS`, counted as `listLost`
 * counts it (`keyLastEnd` is the latest end of a run of a queued run's key), or due that long ago.
 */
export function workflowRunReadyAt(
  run: WorkflowRunRecord,
  now: Date,
  keyLastEnd?: Date
): Date | undefined {
  if (run.availableAt && run.availableAt.getTime() > now.getTime()) return undefined

  const stale = now.getTime() - STALE_RUN_AFTER_MS
  const isFresh = (since: Date | undefined) => since === undefined || since.getTime() > stale

  if (run.status === "queued") {
    if (!isInLine(run) || !isFreshQueuedRun(run, now, keyLastEnd)) return undefined
    return run.queuedAt ?? run.startedAt
  }

  const lease = run.execution?.leaseExpiresAt
  const lapsed = lease === undefined || lease.getTime() <= now.getTime()
  if (run.status === "running") return lease && lapsed && isFresh(lease) ? lease : undefined

  if (!run.wait || !isKnownWaitReason(run.wait.reason) || !isDueRun(run, now)) return undefined
  return lapsed && isFresh(run.wait.wakeAt) ? run.wait.wakeAt : undefined
}

/**
 * Whether a claim may still start a queued run: one lost for `STALE_RUN_AFTER_MS`, as `listLost`
 * counts it, is the sweeper's to end. `keyLastEnd` is the latest end of a run of its key.
 */
export function isFreshQueuedRun(run: WorkflowRunRecord, now: Date, keyLastEnd?: Date): boolean {
  const since = queuedLostSince(run, keyLastEnd)
  return since === undefined || since.getTime() > now.getTime() - STALE_RUN_AFTER_MS
}

/**
 * Since when a queued run in line counts as lost, once nothing takes it: an admitted `.forEach()`
 * child from when it was admitted, a run of a key from when its key last had room (its request,
 * its admission or the latest end of a run of its key, whichever came last), any other from its
 * request.
 */
function queuedLostSince(run: WorkflowRunRecord, keyLastEnd: Date | undefined): Date | undefined {
  if (run.concurrencyKey !== undefined) return keyRoomSince(run, keyLastEnd)

  return run.siblingLimit === undefined ? run.queuedAt : run.admittedAt
}

/** The latest end of `runs`, as a store reads it for a key: `max(finished_at)`. */
export function lastEnd(runs: Iterable<Pick<WorkflowRunRecord, "finishedAt">>): Date | undefined {
  let last: Date | undefined
  for (const run of runs) {
    if (run.finishedAt && (!last || run.finishedAt.getTime() > last.getTime()))
      last = run.finishedAt
  }

  return last
}

function keyRoomSince(run: WorkflowRunRecord, keyLastEnd: Date | undefined): Date {
  const since = Math.max(
    run.queuedAt?.getTime() ?? 0,
    run.admittedAt?.getTime() ?? 0,
    keyLastEnd?.getTime() ?? 0
  )
  return new Date(since)
}

/** A node's children by status, from the records or from counts a store grouped by status. */
export function countWorkflowChildren(
  children: Iterable<Pick<WorkflowRunRecord, "status"> & { readonly count?: number }>
): WorkflowChildRunCounts {
  const counts = { total: 0, queued: 0, running: 0, waiting: 0, succeeded: 0, failed: 0 }
  let cancelled = 0

  for (const child of children) {
    const count = child.count ?? 1
    counts.total += count
    if (child.status === "cancelled") cancelled += count
    else counts[child.status] += count
  }

  return { ...counts, cancelled }
}

/**
 * The parent a node queues children for: running, under the execution that queues them. Anything
 * else, a parent cancelled or taken over meanwhile, queues none.
 */
export function assertQueuesChildren(
  parent: WorkflowRunRecord | null | undefined,
  input: Pick<QueueWorkflowChildRunsInput, "parentRunId" | "executionToken">
): void {
  if (parent?.status === "running" && parent.execution?.token === input.executionToken) return

  throw new WorkflowRunError(
    `[Sixb] Workflow run '${input.parentRunId}' no longer runs under this execution: it starts no child runs.`
  )
}

/**
 * What a retry takes a run back from, read under the run's lock (see `RetryWorkflowRunInput`):
 * a failed run with no child still active and, for a child, a parent that still waits on its node.
 */
export function assertMayRetryRun(input: {
  readonly run: WorkflowRunRecord
  readonly parent?: Pick<WorkflowRunRecord, "status"> | null
  readonly parentNode?: Pick<WorkflowNodeRunRecord, "status"> | null
  /** For a child: its node's other children still active, read under the node's lock. */
  readonly siblingsActive?: number
  readonly activeChildren: number
}): void {
  const { run } = input
  const refuse = (why: string) => {
    throw new WorkflowRunError(`[Sixb] Workflow run '${run.id}' can't be retried: ${why}`)
  }

  if (run.status !== "failed") refuse(`it is ${run.status}, and only a failed run is retried.`)
  if (input.activeChildren > 0) refuse("the runs it started are still stopping.")
  if (run.parentRunId === undefined) return

  if (run.parentNodeRunId === undefined) refuse("a retry of its parent replaced it.")

  const parentWaits = input.parent?.status === "running" || input.parent?.status === "waiting"
  const nodeWaits = input.parentNode?.status === "running" || input.parentNode?.status === "waiting"
  if (!parentWaits || !nodeWaits) refuse("its parent no longer waits for it; retry the parent.")

  if (isParentBusy(input.parentNode, input.siblingsActive ?? 0)) {
    refuse("its parent's step is starting or ending its runs; try again in a moment.")
  }
}

/**
 * Whether a child's node is running with none of its children in progress: between two of its
 * reads of them, about to start the next ones or to end on what it counted. A child retried then
 * would be missed, so it waits for the node to park, which it does while one is in progress.
 */
export function isParentBusy(
  parentNode: Pick<WorkflowNodeRunRecord, "status"> | null | undefined,
  siblingsActive: number
): boolean {
  return parentNode?.status === "running" && siblingsActive === 0
}

/**
 * Whether `other` comes before a queued `run` of its key: it is in progress, or was requested
 * before it. Stores that query say the same in their own language.
 */
export function isAheadInKey(
  other: Pick<
    WorkflowRunRecord,
    "id" | "status" | "queuedAt" | "itemIndex" | "siblingLimit" | "admittedAt"
  >,
  run: Pick<WorkflowRunRecord, "id" | "queuedAt" | "itemIndex">
): boolean {
  if (other.id === run.id) return false
  if (other.status === "running" || other.status === "waiting") return true
  if (other.status !== "queued" || !isInLine(other)) return false

  return compareQueued(other, run) < 0
}

/**
 * Oldest requested first, then by item: the children a node queues in one batch share a time, and
 * their ids do not sort by item (`…:10` before `…:2`). The id settles the rest. Stores that query
 * order by `(queued_at, coalesce(item_index, 0), id)`.
 */
export function compareQueued(
  left: Pick<WorkflowRunRecord, "id" | "queuedAt" | "itemIndex">,
  right: Pick<WorkflowRunRecord, "id" | "queuedAt" | "itemIndex">
): number {
  const byTime = (left.queuedAt?.getTime() ?? 0) - (right.queuedAt?.getTime() ?? 0)
  if (byTime !== 0) return byTime

  const byItem = (left.itemIndex ?? 0) - (right.itemIndex ?? 0)
  if (byItem !== 0) return byItem

  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
}

/**
 * `listLost` over rows held in memory, workflows' rule included (see `WorkflowRunStorage.listLost`):
 * of the queued runs with a key, only the oldest of a key with room under its limit is looked at,
 * and only from when its key had room for it. Stores that query say the same in their own
 * language.
 */
export function selectLostWorkflowRuns(
  runs: Iterable<WorkflowRunRecord>,
  input: ListLostWorkflowRunsInput
): readonly LostWorkflowRunRecord[] {
  const all = [...runs].filter((run) => run.projectId === input.projectId)
  const byKey = new Map<string, WorkflowRunRecord[]>()

  for (const run of all) {
    if (run.concurrencyKey === undefined || (run.status === "queued" && !isInLine(run))) continue

    const key = JSON.stringify([run.workflowId, run.concurrencyKey])
    byKey.set(key, [...(byKey.get(key) ?? []), run])
  }

  const candidates = all.flatMap((run): LostWorkflowRunRecord[] => {
    if (run.status !== "queued") return [run]

    // A child waits for its node to admit it; once admitted, it is lost from then without a job.
    if (run.siblingLimit !== undefined && run.concurrencyKey === undefined) {
      return run.admittedAt ? [{ ...run, roomSince: run.admittedAt }] : []
    }
    if (run.concurrencyKey === undefined) return [run]
    if (!isInLine(run)) return []

    const key = byKey.get(JSON.stringify([run.workflowId, run.concurrencyKey])) ?? []
    const [head] = key.filter((other) => other.status === "queued").sort(compareQueued)
    const inProgress = key.filter(
      (other) => other.status === "running" || other.status === "waiting"
    ).length
    const limit = input.concurrencyLimits?.get(run.workflowId) ?? 1
    if (head?.id !== run.id || inProgress >= limit) return []

    return [{ ...run, roomSince: keyRoomSince(run, lastEnd(key)) }]
  })

  return selectLostRuns(candidates, input)
}

/**
 * A run as `listLost` would list it, decided under its lock for `cancelLost`, or null while a
 * queued run is not lost however old: a child its node has not admitted, or a run of a key that is
 * full or has another queued run before it. For a queued run of a key, `key` holds the runs ahead
 * of it, read under the key's lock as `planWorkflowRunClaim` reads them but one past the limit, and
 * the latest end of a run of its key.
 */
export function lostWorkflowRunCandidate(
  run: WorkflowRunRecord,
  key?: {
    readonly limit: number
    readonly ahead: readonly WorkflowRunRecord[]
    readonly lastEnd?: Date
  }
): LostWorkflowRunRecord | null {
  if (run.status !== "queued") return run

  if (run.siblingLimit !== undefined && run.concurrencyKey === undefined) {
    return run.admittedAt ? { ...run, roomSince: run.admittedAt } : null
  }
  if (run.concurrencyKey === undefined) return run
  if (!isInLine(run) || !key) return null

  const behind = key.ahead.some((other) => other.status === "queued")
  if (behind || key.ahead.length >= key.limit) return null

  return { ...run, roomSince: keyRoomSince(run, key.lastEnd) }
}

/** Validate the semantic link between a durable workflow run and its immutable execution. */
export async function assertWorkflowRunExecution(input: {
  readonly executions: ExecutionStorage
  readonly projectId: string
  readonly executionId: string
  readonly runId: string
  readonly workflowId: string
}): Promise<void> {
  const execution = await findPrimitiveRunExecution({
    executions: input.executions,
    projectId: input.projectId,
    executionId: input.executionId,
    primitive: { kind: "workflow", id: input.workflowId, runId: input.runId },
    sourceTypes: ["execution", "schedule", "event"],
  })
  if (!execution) {
    invalidExecution(input.executionId, input.runId)
  }

  if (execution.source.type === "schedule" || execution.source.type === "event") {
    if (execution.requestedBy !== undefined) {
      invalidExecution(input.executionId, input.runId)
    }
    return
  }

  // ExecutionStorage already validates the immutable parent reference, correlation id, and
  // requested-by propagation. This boundary only owns the workflow-specific source restriction.
  if (execution.source.type !== "execution") {
    invalidExecution(input.executionId, input.runId)
  }
}

/** Validate the semantic link between a Workflow Agent-node run and its child execution. */
export async function assertWorkflowAgentNodeRunExecution(input: {
  readonly executions: ExecutionStorage
  readonly projectId: string
  readonly executionId: string
  readonly nodeRunId: string
  readonly actorId: string
  readonly workflowExecutionId: string
}): Promise<void> {
  const execution = await findAgentRunExecution({
    executions: input.executions,
    projectId: input.projectId,
    executionId: input.executionId,
    runId: input.nodeRunId,
    authority: { type: "managed", serviceAccountId: agentServiceAccountId(input.actorId) },
  })
  if (
    !execution ||
    execution.source.type !== "execution" ||
    execution.source.executionId !== input.workflowExecutionId
  ) {
    throw new WorkflowRunError(
      `[Sixb] Execution '${input.executionId}' does not authorize Workflow Agent-node run '${input.nodeRunId}'.`
    )
  }
}

function invalidExecution(executionId: string, runId: string): never {
  throw new WorkflowRunError(
    `[Sixb] Execution '${executionId}' does not authorize workflow run '${runId}'.`
  )
}
