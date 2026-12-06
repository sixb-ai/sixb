import { StorageTransactionError } from "../errors"
import { holdsRun } from "../run-claim"
import {
  type CancelWorkflowRunInput,
  type ResumedWorkflowRun,
  type ResumeWorkflowRunInput,
  type WakeWorkflowRunInput,
  WORKFLOW_WAIT_REASONS,
  type WorkflowRunRecord,
  type WorkflowRunStatus,
  type WorkflowWaitReason,
} from "./types"

/** Whether this version knows a wait's reason. One recorded by a newer version is left to it. */
export function isKnownWaitReason(reason: string): reason is WorkflowWaitReason {
  return WORKFLOW_WAIT_REASONS.some((known) => known === reason)
}

/**
 * Whether a run waits on this node. A run an older version parked names no node, and whatever
 * wakes it is taken at its word.
 */
export function waitsOnNode(
  run: Pick<WorkflowRunRecord, "status" | "wait">,
  nodeRunId: string
): boolean {
  if (run.status !== "waiting") return false

  return run.wait === undefined || run.wait.nodeRunId === nodeRunId
}

/** A wake only ever brings a run's wake time forward. */
function earlierWake(current: Date | undefined, next: Date): Date {
  return current && current.getTime() < next.getTime() ? current : next
}

/**
 * The wake a store keeps on a run: on a waiting run, when it is due; on a running one, the wake
 * that landed for the node it will park on next.
 */
interface StoredWake {
  readonly status: WorkflowRunStatus
  /** The node the wait or the kept wake is for. A run an older version parked names none. */
  readonly nodeRunId?: string
  readonly wakeAt?: Date
}

/**
 * What a wake does: moves a waiting run's time earlier, keeps a wake for a running run's next park
 * on that node, or nothing at all (`null`) for a run that neither waits on that node nor runs.
 */
export function planWake(
  stored: StoredWake,
  input: Pick<WakeWorkflowRunInput, "nodeRunId" | "wakeAt">
): { readonly wakeAt: Date; readonly earlier: boolean } | null {
  const wakeAt = input.wakeAt ?? new Date()
  const sameNode = stored.nodeRunId === undefined || stored.nodeRunId === input.nodeRunId

  if (stored.status === "waiting" && !sameNode) return null
  if (stored.status !== "waiting" && stored.status !== "running") return null

  // A running run keeps one wake, for the node it parks on next: a wake for another replaces it.
  const current = sameNode ? stored.wakeAt : undefined
  const earlier = current === undefined || wakeAt.getTime() < current.getTime()

  return { wakeAt: earlier ? wakeAt : current, earlier }
}

/** When a park on `nodeRunId` is due: its own time, or a wake kept for that node, the earlier. */
export function parkWakeAt(
  kept: { readonly nodeRunId?: string; readonly wakeAt?: Date },
  input: { readonly nodeRunId: string; readonly wakeAt?: Date }
): Date | undefined {
  const pending = kept.nodeRunId === input.nodeRunId ? kept.wakeAt : undefined
  if (!pending) return input.wakeAt
  if (!input.wakeAt) return pending

  return earlierWake(pending, input.wakeAt)
}

/**
 * Why a run an older version parked waits: before waits were recorded, only an agent step parked
 * a run.
 */
export const LEGACY_WAIT_REASON: WorkflowWaitReason = "agent"

/**
 * What a resume does with the run it found, in the transaction that holds it. The claim that took
 * the run as it waits resumes it under its own token; any other execution that still holds the run
 * keeps it, and a resume that finds the run moved on changes nothing.
 */
export function planWorkflowRunResume(
  run: WorkflowRunRecord,
  input: Pick<ResumeWorkflowRunInput, "nodeRunId" | "resumedAt" | "execution">
): Exclude<ResumedWorkflowRun, { readonly outcome: "resumed" }> | { readonly outcome: "resume" } {
  const now = input.resumedAt ?? new Date()

  const active = run.status === "running" || run.status === "waiting"
  const heldElsewhere =
    run.execution !== undefined &&
    run.execution.token !== input.execution?.token &&
    !holdsRun(run, undefined, now)
  if (active && heldElsewhere && run.execution) {
    return { outcome: "held", run, ownedUntil: run.execution.queueLeaseExpiresAt }
  }

  const waits =
    input.nodeRunId === undefined ? run.status === "waiting" : waitsOnNode(run, input.nodeRunId)
  if (!waits) return { outcome: "settled", run }

  return { outcome: "resume" }
}

/**
 * Refuses a cancel that found an active node its caller did not see: a park or a start that landed
 * since. Retrying the cancel ends that node's wait with the rest.
 */
export function assertCancelSawNodes(
  input: Pick<CancelWorkflowRunInput, "id" | "nodeRunIds">,
  active: readonly string[]
): void {
  const seen = input.nodeRunIds
  if (seen === undefined || active.every((id) => seen.includes(id))) return

  throw new StorageTransactionError(
    `[Sixb] A node of workflow run '${input.id}' started or parked while it was cancelled; cancel it again.`,
    { code: "serialization_failure" }
  )
}
