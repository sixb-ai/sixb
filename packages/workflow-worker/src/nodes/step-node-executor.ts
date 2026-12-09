import { captureSixbFailure, createSixbError } from "@sixb/core/internal/errors"
import { waitUnlessAborted } from "@sixb/core/internal/workers"
import type { WorkflowStepNodeDefinition } from "@sixb/core/internal/workflows"
import {
  isRetryableStepError,
  resolveStepRetryPolicy,
  snapshotWorkflowStepInput,
  snapshotWorkflowStepOutput,
  stepRetryDelayMs,
  validateWorkflowStepInput,
  validateWorkflowStepOutput,
} from "@sixb/core/internal/workflows"
import type { SixbFailure, WorkflowNodeRunRecord, WorkflowRunFailureCode } from "@sixb/core/storage"
import { WORKFLOW_RUN_FAILURE_CODES } from "@sixb/core/storage"
import { bindToAttempt } from "../execution/attempt-facade"
import { readRecordedStepInput } from "../execution/definition-check"
import type {
  PreparedWorkflowNode,
  WorkflowNodeExecutionContext,
  WorkflowNodeExecutor,
  WorkflowNodeOutcome,
} from "../execution/node-executor"
import { workflowNodeFailure } from "../execution/node-failure"
import { parkWorkflowRun } from "../execution/park"
import { throwIfAborted } from "../normalize"
import { requireRecordInput, resolveNodeInput } from "./mapper"

/**
 * A wait shorter than this between two attempts passes in the worker: parking and resuming the
 * run would cost more than it frees. A longer one parks the run until its next attempt is due.
 */
export const IN_PROCESS_RETRY_MAX_MS = 10_000

export const stepNodeExecutor: WorkflowNodeExecutor<WorkflowStepNodeDefinition> = {
  type: "step",

  prepare({ node, context }) {
    return prepareStepInput(node, context)
  },

  /**
   * The input a running node was given, read back when its run recovers or wakes for its next
   * attempt: a mapper that reads the clock or makes an id would compute another. A node that ended
   * and runs again, through a run retry, is prepared anew on the workflow deployed now.
   */
  restore({ node, nodeRun, context }) {
    if (nodeRun.status !== "running") return prepareStepInput(node, context)

    const stepInput = readRecordedStepInput({
      workflow: context.workflow,
      workflowRunId: context.job.id,
      node,
      nodeRun,
      valueTypesById: context.valueTypesById,
    })

    return { input: stepInput, inputSnapshot: nodeRun.input }
  },

  /**
   * Runs the step's attempts on one node run. An attempt that fails for a reason another can fix
   * is recorded on the node, and the next one starts after its backoff: in the worker when that is
   * short, otherwise once the parked run is due again.
   */
  async execute({ node, nodeRun, prepared, context }) {
    const stepInput = requireRecordInput({
      value: prepared.input,
      workflowId: context.workflow.id,
      workflowRunId: context.job.id,
      nodeId: node.id,
      nodeRunId: nodeRun.id,
    })
    const policy = resolveStepRetryPolicy(node.step)

    context.markSideEffectBoundaryPassed()

    let current = nodeRun
    for (;;) {
      try {
        return await runStepAttempt({ node, nodeRun: current, stepInput, context })
      } catch (error) {
        // A worker that stops is not the step failing: the attempt runs again on recovery. An
        // `AbortError` the step throws itself is: it retries like any other error.
        if (context.signal.aborted) throw error

        const tried = attemptsSinceStart(current)
        if (tried >= policy.attempts || !isRetryableStepError(error)) throw error

        const delayMs = stepRetryDelayMs(policy, tried)

        current = await context.runtime.workflowRuns.nodes.retry({
          projectId: context.runtime.projectId,
          id: current.id,
          error: attemptFailure(error, { node, context, nodeRunId: current.id }),
          executionToken: context.job.execution.token,
        })

        if (delayMs >= IN_PROCESS_RETRY_MAX_MS) {
          return parkUntilNextAttempt({ context, nodeRun: current, delayMs })
        }

        await waitUnlessAborted(delayMs, context.signal)
        throwIfAborted(context.signal)
      }
    }
  },
}

/**
 * The attempts the node made since it last started: a retry of its run restarts the count, so the
 * step gets all of its policy's attempts again. Its `attempt` keeps counting, for `attemptKey`.
 */
function attemptsSinceStart(nodeRun: WorkflowNodeRunRecord): number {
  return nodeRun.attempt - (nodeRun.restartAttempt ?? 1) + 1
}

/** The step's input, from its mapper or the output before it, checked against its declaration. */
function prepareStepInput(
  node: WorkflowStepNodeDefinition,
  context: WorkflowNodeExecutionContext
): PreparedWorkflowNode {
  const rawInput = resolveNodeInput({
    mapper: node.mapper,
    declared: node.step.input,
    nodeId: node.id,
    context,
  })
  const nodeInput = requireRecordInput({
    value: rawInput,
    workflowId: context.workflow.id,
    workflowRunId: context.job.id,
    nodeId: node.id,
  })
  const stepInput = validateWorkflowStepInput({
    workflowId: context.workflow.id,
    step: node.step,
    value: nodeInput,
    valueTypesById: context.valueTypesById,
  })
  const inputSnapshot = snapshotWorkflowStepInput({
    workflowId: context.workflow.id,
    step: node.step,
    value: stepInput,
    valueTypesById: context.valueTypesById,
  })

  return {
    input: stepInput,
    inputSnapshot,
  }
}

async function runStepAttempt(input: {
  readonly node: WorkflowStepNodeDefinition
  readonly nodeRun: WorkflowNodeRunRecord
  readonly stepInput: Readonly<Record<string, unknown>>
  readonly context: WorkflowNodeExecutionContext
}): Promise<WorkflowNodeOutcome> {
  const { node, nodeRun, context } = input
  const { step } = node
  const runId = context.job.id
  const attempt = nodeRun.attempt
  const logger = context.logSession.withContext({ stepId: step.id })

  const handlerContext = {
    input: input.stepInput,
    logger,
    runId,
    attempt,
    attemptKey: `${runId}:${node.key}:attempt:${attempt}`,
  }

  const rawOutput =
    step.timeoutMs === undefined
      ? await step.handler({
          ...handlerContext,
          sixb: context.runtime.sixb,
          signal: context.signal,
        })
      : await runWithinDeadline({ ...input, timeoutMs: step.timeoutMs }, (sixb, signal) =>
          step.handler({ ...handlerContext, sixb, signal })
        )
  throwIfAborted(context.signal)

  const validatedOutput = validateWorkflowStepOutput({
    workflowId: context.workflow.id,
    step,
    value: rawOutput,
    valueTypesById: context.valueTypesById,
  })
  const outputSnapshot = snapshotWorkflowStepOutput({
    workflowId: context.workflow.id,
    step,
    value: validatedOutput,
    valueTypesById: context.valueTypesById,
  })
  const output: Record<string, unknown> = { ...validatedOutput }

  return {
    outputSnapshot,
    statePatch: {
      current: output,
      steps: {
        [node.key]: output,
      },
    },
  }
}

/**
 * Runs one attempt against its deadline. Past it, the attempt's signal aborts, its `sixb` refuses
 * every call, and the step moves on without it: whatever it still computes is dropped.
 */
async function runWithinDeadline<T>(
  input: {
    readonly node: WorkflowStepNodeDefinition
    readonly nodeRun: WorkflowNodeRunRecord
    readonly context: WorkflowNodeExecutionContext
    readonly timeoutMs: number
  },
  run: (
    sixb: WorkflowNodeExecutionContext["runtime"]["sixb"],
    signal: AbortSignal
  ) => T | Promise<T>
): Promise<T> {
  const { node, nodeRun, context, timeoutMs } = input
  const deadline = new AbortController()
  const signal = AbortSignal.any([context.signal, deadline.signal])
  const sixb = bindToAttempt(context.runtime.sixb, deadline.signal)

  let timer: ReturnType<typeof setTimeout> | undefined
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const timeout = stepTimeoutError(input)

      // Settled first, so the timeout is the attempt's error, not what the aborted code throws.
      reject(timeout)
      deadline.abort(timeout)
    }, timeoutMs)
  })
  const attempt = Promise.resolve().then(() => run(sixb, signal))

  try {
    return await Promise.race([attempt, expired])
  } finally {
    clearTimeout(timer)

    if (deadline.signal.aborted) {
      attempt.catch(() => undefined)
      console.warn(
        `[SixbWorkflowWorker] Step '${node.step.id}' of workflow run '${context.job.id}' passed its ${timeoutMs} ms limit on attempt ${nodeRun.attempt}. The attempt was abandoned: its sixb refuses calls, and what it still returns is dropped.`
      )
    }
  }
}

function stepTimeoutError(input: {
  readonly node: WorkflowStepNodeDefinition
  readonly nodeRun: WorkflowNodeRunRecord
  readonly context: WorkflowNodeExecutionContext
  readonly timeoutMs: number
}) {
  const { node, nodeRun, context, timeoutMs } = input

  return createSixbError(
    "workflow.step_timeout",
    `[Sixb] Step '${node.step.id}' did not finish attempt ${nodeRun.attempt} within its timeoutMs of ${timeoutMs} ms.`,
    {
      details: {
        workflowId: context.workflow.id,
        workflowRunId: context.job.id,
        nodeId: node.id,
        nodeRunId: nodeRun.id,
        stepId: node.step.id,
        attempt: nodeRun.attempt,
        timeoutMs,
      },
    }
  )
}

/** An attempt's error as the node records it: the failure the node would end with. */
function attemptFailure(
  error: unknown,
  input: Parameters<typeof workflowNodeFailure>[1]
): SixbFailure<WorkflowRunFailureCode> {
  return captureSixbFailure(workflowNodeFailure(error, input), {
    allowedCodes: WORKFLOW_RUN_FAILURE_CODES,
    defaultCode: "internal.unexpected",
  })
}

/**
 * Parks the run until its next attempt is due. The attempt is already recorded: a worker that stops
 * before the park leaves the node running on that attempt, which recovery runs at once.
 */
async function parkUntilNextAttempt(input: {
  readonly context: WorkflowNodeExecutionContext
  readonly nodeRun: WorkflowNodeRunRecord
  readonly delayMs: number
}): Promise<WorkflowNodeOutcome> {
  const { context, nodeRun } = input
  const waitingAt = new Date()

  const park = await parkWorkflowRun({
    context,
    nodeRun,
    reason: "retry",
    waitingAt,
    wakeAt: new Date(waitingAt.getTime() + input.delayMs),
  })

  return { status: "waiting", park }
}
