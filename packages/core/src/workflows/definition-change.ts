import { withFailureMessage } from "../errors/failure-message"
import { createSixbError, isSixbError } from "../errors/internal"
import type {
  WorkflowNodeRunRecord,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "../storage/workflow-runs"
import type { WorkflowDefinition } from "./types"

/**
 * How long after a release's first worker registered its shape a worker of an older release leaves
 * that release's runs to it: past this, the older code is a rollback, not a deploy rolling out.
 */
export const ROLLING_DEPLOY_WINDOW_MS = 30 * 60_000

/**
 * A run goes on with what it did only where nothing it did has moved: each node it started is still
 * there, at the same position, with the same kind, id and key. Returns the first node that moved
 * and how, or null when none did. The worker checks this on every resume and recovery, and the
 * review routes before they take an answer for the run.
 */
export function startedNodesChange(input: {
  readonly workflow: WorkflowDefinition
  readonly nodeRuns: readonly WorkflowNodeRunRecord[]
}): { readonly nodeRun: WorkflowNodeRunRecord; readonly reason: string } | null {
  for (const nodeRun of input.nodeRuns) {
    const reason = startedNodeChange(input.workflow, nodeRun)
    if (reason) return { nodeRun, reason }
  }

  return null
}

/**
 * How a node a run started no longer matches the workflow, in a sentence, or null: it must keep
 * its position, kind, id and key for the run to go on with what it recorded.
 */
export function startedNodeChange(
  workflow: WorkflowDefinition,
  nodeRun: WorkflowNodeRunRecord
): string | null {
  const node = workflow.nodes[nodeRun.nodeIndex]
  const started = describeNode(nodeRun)

  if (!node) return `${started} is no longer in the workflow.`
  if (node.type !== nodeRun.nodeType || node.id !== nodeRun.nodeId) {
    return `${started} is now ${node.type} '${node.id}'.`
  }
  if (node.key !== nodeRun.nodeKey) {
    return `${started} now has the key '${node.key}' instead of '${nodeRun.nodeKey}'.`
  }

  return null
}

/**
 * Whether the run last ran on a newer release than the one whose shape is `definitionHash`, one
 * whose workers started less than {@link ROLLING_DEPLOY_WINDOW_MS} ago: during a rolling deploy,
 * an older release must not fail what the newer one started. Past the window, or for a run that
 * last ran on an older release, a definition change stands.
 *
 * Releases are ordered by when their shape was first seen, and the window runs from the last
 * start of a worker of the newer one: a release deployed again after a rollback gets its window
 * again, and an older worker restarted meanwhile stays the older one.
 */
export async function ranOnNewerRelease(input: {
  readonly workflowRuns: WorkflowRunStorage
  readonly projectId: string
  /** The run: the hash of the shape it last ran on. */
  readonly run: Pick<WorkflowRunRecord, "definitionHash">
  /** The hash of this release's shape of the run's workflow. */
  readonly definitionHash: string | undefined
}): Promise<boolean> {
  const recorded = input.run.definitionHash
  if (!recorded || !input.definitionHash || recorded === input.definitionHash) return false

  const [theirs, ours] = await Promise.all([
    input.workflowRuns.definitions.get({ projectId: input.projectId, hash: recorded }),
    input.workflowRuns.definitions.get({ projectId: input.projectId, hash: input.definitionHash }),
  ])
  if (!theirs || !ours) return false

  return (
    theirs.registeredAt > ours.registeredAt &&
    Date.now() - theirs.lastRegisteredAt.getTime() < ROLLING_DEPLOY_WINDOW_MS
  )
}

export function isWorkflowDefinitionChange(error: unknown): boolean {
  return isSixbError(error) && error.code === "workflow.definition_changed"
}

/**
 * `workflow.definition_changed` for a run, naming the node when there is one. Its durable message
 * is the reason alone, such as "Node 2, intervention 'review', is now step 'check'."
 */
export function workflowDefinitionChanged(input: {
  readonly workflowId: string
  readonly workflowRunId: string
  readonly nodeRun?: WorkflowNodeRunRecord
  readonly reason: string
  readonly cause?: unknown
}): Error {
  const { nodeRun } = input
  const error = createSixbError(
    "workflow.definition_changed",
    `[Sixb] Workflow run '${input.workflowRunId}' can't resume on workflow '${input.workflowId}' as it is now: ${input.reason}`,
    {
      ...(input.cause === undefined ? {} : { cause: input.cause }),
      details: {
        workflowId: input.workflowId,
        workflowRunId: input.workflowRunId,
        ...(nodeRun
          ? { nodeRunId: nodeRun.id, nodeId: nodeRun.nodeId, nodeIndex: nodeRun.nodeIndex }
          : {}),
        // Framework-authored, from the shapes alone: the run's page says why, as for any reason.
        reason: input.reason,
      },
    }
  )

  return withFailureMessage(error, input.reason)
}

/** "Node 2, intervention 'review'," */
export function describeNode(nodeRun: WorkflowNodeRunRecord): string {
  return `Node ${nodeRun.nodeIndex + 1}, ${nodeRun.nodeType} '${nodeRun.nodeId}',`
}
