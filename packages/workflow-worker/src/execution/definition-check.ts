import type { ValueType, WorkflowDefinition } from "@sixb/core"
import type { WorkflowStepNodeDefinition } from "@sixb/core/internal/workflows"
import {
  describeNode,
  isWorkflowDefinitionChange,
  ranOnNewerRelease,
  startedNodesChange,
  validateWorkflowStepInput,
  WorkflowValidationError,
  workflowDefinitionChanged,
} from "@sixb/core/internal/workflows"
import type {
  WorkflowNodeRunRecord,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "@sixb/core/storage"

export { ROLLING_DEPLOY_WINDOW_MS } from "@sixb/core/internal/workflows"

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
 * release than this worker's, last registered less than {@link ROLLING_DEPLOY_WINDOW_MS} ago: during a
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
  const change = startedNodesChange(input)
  if (!change) return

  throw workflowDefinitionChanged({
    workflowId: input.workflow.id,
    workflowRunId: input.workflowRunId,
    ...change,
  })
}

/**
 * A step waiting for, or running, its next attempt runs it on the input it recorded, read back
 * through today's schema. A resume checks it before it takes the run up, inside
 * {@link unlessNewerRelease}, so an older worker leaves a newer release's run to it.
 */
export function assertRecordedStepInputFits(input: {
  readonly workflow: WorkflowDefinition
  readonly workflowRunId: string
  readonly nodeRun: WorkflowNodeRunRecord
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): void {
  const node = input.workflow.nodes[input.nodeRun.nodeIndex]
  if (node?.type !== "step") return

  readRecordedStepInput({ ...input, node })
}

/** The input a step's node run recorded, as today's step declares it. */
export function readRecordedStepInput(input: {
  readonly workflow: WorkflowDefinition
  readonly workflowRunId: string
  readonly node: WorkflowStepNodeDefinition
  readonly nodeRun: WorkflowNodeRunRecord
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Readonly<Record<string, unknown>> {
  return whereStoredValuesFit(
    { workflowId: input.workflow.id, workflowRunId: input.workflowRunId },
    { value: "nodeInput", nodeRun: input.nodeRun },
    () =>
      validateWorkflowStepInput({
        workflowId: input.workflow.id,
        step: input.node.step,
        value: input.nodeRun.input,
        valueTypesById: input.valueTypesById,
      })
  )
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
    | { readonly value: "nodeInput" | "output"; readonly nodeRun: WorkflowNodeRunRecord },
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

    if (stored.value === "nodeInput") {
      throw workflowDefinitionChanged({
        ...run,
        nodeRun: stored.nodeRun,
        reason: `${describeNode(stored.nodeRun)} was given an input that no longer fits its schema.`,
        cause: error,
      })
    }

    throw workflowDefinitionChanged({
      ...run,
      nodeRun: stored.nodeRun,
      reason: `${describeNode(stored.nodeRun)} returned an output that no longer fits its schema.`,
      cause: error,
    })
  }
}
