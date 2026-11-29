import type { WorkflowDefinition } from "@sixb/core"
import { createSixbError, isSixbError, withFailureMessage } from "@sixb/core/internal/errors"
import { WorkflowValidationError } from "@sixb/core/internal/workflows"
import type {
  WorkflowNodeRunRecord,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "@sixb/core/storage"

/**
 * How long after a release's first worker registered its shape a worker of an older release leaves
 * that release's runs to it: past this, the older code is a rollback, not a deploy rolling out.
 */
export const ROLLING_DEPLOY_WINDOW_MS = 30 * 60_000

/**
 * A run this worker can't run but another can: its workflow isn't defined here (removed, or newer
 * than this worker), or it last ran on a newer release still rolling out. It is left for a worker
 * that can run it, spends none of the run's attempts, and never ends the run.
 */
export class WorkflowPutBackError extends Error {
  readonly name = "WorkflowPutBackError"
  /** Why this worker can't run it, completing "Workflow run '<id>' …". */
  readonly why: string

  constructor(run: Pick<WorkflowRunRecord, "id" | "workflowId">, reason: "unknown" | "newer") {
    const why =
      reason === "unknown"
        ? `is of workflow '${run.workflowId}', which this worker doesn't define`
        : `last ran on a newer version of workflow '${run.workflowId}' than this worker's`

    super(`[SixbWorkflowWorker] Workflow run '${run.id}' ${why}; leaving it to that version.`)
    this.why = why
  }
}

export function isPutBack(error: unknown): error is WorkflowPutBackError {
  return error instanceof WorkflowPutBackError
}

/**
 * Runs `check`, and turns a definition change into a put-back when the run last ran on a newer
 * release than this worker's, registered less than {@link ROLLING_DEPLOY_WINDOW_MS} ago: during a
 * rolling deploy, an older worker must not fail what the newer one started. Past the window, or for
 * a run that last ran on an older release, the change stands.
 */
export async function unlessNewerRelease<T>(
  input: {
    readonly workflowRuns: WorkflowRunStorage
    readonly projectId: string
    readonly run: WorkflowRunRecord
    /** The hash of this worker's shape of the run's workflow. */
    readonly definitionHash: string | undefined
  },
  check: () => Promise<T>
): Promise<T> {
  try {
    return await check()
  } catch (error) {
    if (isWorkflowDefinitionChange(error) && (await ranOnNewerRelease(input))) {
      throw new WorkflowPutBackError(input.run, "newer")
    }

    throw error
  }
}

async function ranOnNewerRelease(input: {
  readonly workflowRuns: WorkflowRunStorage
  readonly projectId: string
  readonly run: WorkflowRunRecord
  readonly definitionHash: string | undefined
}): Promise<boolean> {
  const recorded = input.run.definitionHash
  if (!recorded || !input.definitionHash || recorded === input.definitionHash) return false

  const [theirs, ours] = await Promise.all([
    input.workflowRuns.definitions.get({ projectId: input.projectId, hash: recorded }),
    input.workflowRuns.definitions.get({ projectId: input.projectId, hash: input.definitionHash }),
  ])
  if (!theirs || !ours) return false

  const registeredAt = theirs.registeredAt.getTime()
  return (
    registeredAt > ours.registeredAt.getTime() &&
    Date.now() - registeredAt < ROLLING_DEPLOY_WINDOW_MS
  )
}

/**
 * A run resumes on the code the worker runs now, which a deploy may have changed since the run
 * started. It goes on only where nothing it already did has moved: each node it started is still
 * there, at the same position, with the same kind, id and key. The outputs it stored are checked
 * where they are read back, against today's schemas ({@link whereStoredValuesFit}), so a value type
 * that gained an enum value passes and one that lost a field does not.
 *
 * Anything else ends the run `failed` with `workflow.definition_changed`, naming the node, unless
 * a newer release ran it last ({@link unlessNewerRelease}).
 */
export function assertStartedNodesUnchanged(input: {
  readonly workflow: WorkflowDefinition
  readonly workflowRunId: string
  readonly nodeRuns: readonly WorkflowNodeRunRecord[]
}): void {
  const { workflow, workflowRunId } = input

  for (const nodeRun of input.nodeRuns) {
    const node = workflow.nodes[nodeRun.nodeIndex]
    const started = describeNode(nodeRun)

    const reason = !node
      ? `${started} is no longer in the workflow.`
      : node.type !== nodeRun.nodeType || node.id !== nodeRun.nodeId
        ? `${started} is now ${node.type} '${node.id}'.`
        : node.key !== nodeRun.nodeKey
          ? `${started} now has the key '${node.key}' instead of '${nodeRun.nodeKey}'.`
          : null

    if (reason) {
      throw workflowDefinitionChanged({
        workflowId: workflow.id,
        workflowRunId,
        nodeRun,
        reason,
      })
    }
  }
}

/**
 * Runs `read`, which reads a stored value back through today's schema, and says which value no
 * longer fits if it throws. The validation error stays the cause: its message may quote the value,
 * so the durable failure only names the node.
 */
export function whereStoredValuesFit<T>(
  run: { readonly workflowId: string; readonly workflowRunId: string },
  stored:
    | { readonly value: "input" }
    | { readonly value: "output" | "response"; readonly nodeRun: WorkflowNodeRunRecord },
  read: () => T
): T {
  try {
    return read()
  } catch (error) {
    if (!(error instanceof WorkflowValidationError)) throw error

    if (stored.value === "input") {
      throw workflowDefinitionChanged({
        ...run,
        reason: "The run's input no longer fits the workflow's input schema.",
        cause: error,
      })
    }

    const value = stored.value === "output" ? "returned an output" : "has a response"
    throw workflowDefinitionChanged({
      ...run,
      nodeRun: stored.nodeRun,
      reason: `${describeNode(stored.nodeRun)} ${value} that no longer fits its schema.`,
      cause: error,
    })
  }
}

export function isWorkflowDefinitionChange(error: unknown): boolean {
  return isSixbError(error) && error.code === "workflow.definition_changed"
}

function describeNode(nodeRun: WorkflowNodeRunRecord): string {
  return `Node ${nodeRun.nodeIndex + 1}, ${nodeRun.nodeType} '${nodeRun.nodeId}',`
}

function workflowDefinitionChanged(input: {
  readonly workflowId: string
  readonly workflowRunId: string
  readonly nodeRun?: WorkflowNodeRunRecord
  readonly reason: string
  readonly cause?: unknown
}): Error {
  const { nodeRun } = input
  const error = createSixbError(
    "workflow.definition_changed",
    `[SixbWorkflowWorker] Workflow run '${input.workflowRunId}' can't resume on workflow '${input.workflowId}' as it is now: ${input.reason}`,
    {
      ...(input.cause === undefined ? {} : { cause: input.cause }),
      details: {
        workflowId: input.workflowId,
        workflowRunId: input.workflowRunId,
        ...(nodeRun
          ? { nodeRunId: nodeRun.id, nodeId: nodeRun.nodeId, nodeIndex: nodeRun.nodeIndex }
          : {}),
      },
    }
  )

  return withFailureMessage(error, input.reason)
}
