import { type ValueType, type WorkflowDefinition, WorkflowValidationError } from "@sixb/core"
import { captureSixbFailure, createSixbError } from "@sixb/core/internal/errors"
import { resolveLoggingService } from "@sixb/core/internal/logging"
import { waitsOnNode } from "@sixb/core/internal/storage"
import { RunOwnedElsewhereError } from "@sixb/core/internal/workers"
import type {
  WorkflowAgentNodeDefinition,
  WorkflowInterventionNodeDefinition,
  WorkflowIOSnapshot,
  WorkflowNodeDefinition,
} from "@sixb/core/internal/workflows"
import {
  snapshotWorkflowInput,
  snapshotWorkflowInterventionResponse,
  unwrapWorkflowNodeFailure,
  validateWorkflowAgentStepOutput,
  validateWorkflowInput,
  validateWorkflowInterventionResponse,
  validateWorkflowOutput,
  validateWorkflowStepOutput,
  workflowInterventionRecordId,
} from "@sixb/core/internal/workflows"
import type {
  SixbFailure,
  WorkflowInterventionRecord,
  WorkflowInterventionStorage,
  WorkflowNodeRunRecord,
  WorkflowRunFailureCode,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "@sixb/core/storage"
import { WORKFLOW_RUN_FAILURE_CODES } from "@sixb/core/storage"
import { currentRunOutput } from "../nodes/end-node-executor"
import { statusForFailure, throwIfAborted } from "../normalize"
import { noopWorkflowRunObserver, WorkflowRunRecorder } from "../recorder"
import type {
  RunWorkflowJobInput,
  RunWorkflowResumeJobInput,
  WorkflowJob,
  WorkflowLogSession,
  WorkflowRunResult,
} from "../types"
import {
  assertStartedNodesUnchanged,
  unlessNewerRelease,
  whereStoredValuesFit,
} from "./definition-check"
import type { WorkflowExecutionState, WorkflowNodeExecutorRegistry } from "./node-executor"
import { workflowNodeFailure } from "./node-failure"
import { WorkflowNodeRunner } from "./workflow-node-runner"

/** Nodes a resume takes back to running, to run again: a step's attempt, a child node's look. */
const REOPENED_ON_RESUME: ReadonlySet<WorkflowNodeRunRecord["nodeType"]> = new Set([
  "step",
  "workflow",
  "forEach",
])

interface WorkflowResumeContext {
  readonly signal: AbortSignal
  readonly workflow: WorkflowDefinition
  readonly valueTypesById: ReadonlyMap<string, ValueType>
  readonly run: WorkflowRunRecord
  readonly nodeRun: WorkflowNodeRunRecord
}

export class WorkflowRunSession {
  private sideEffectBoundaryPassed = false

  private constructor(
    private readonly dependencies: {
      readonly runtime: RunWorkflowJobInput["runtime"]
      readonly job: WorkflowJob
      readonly workflow: WorkflowDefinition
      readonly signal: AbortSignal
      readonly logSession: WorkflowLogSession
      readonly valueTypesById: ReadonlyMap<string, ValueType>
      readonly workflowInputSnapshot: WorkflowIOSnapshot
      readonly state: WorkflowExecutionState
      readonly recorder: WorkflowRunRecorder
      readonly runner: WorkflowNodeRunner
      readonly onRunFailed?: RunWorkflowJobInput["onRunFailed"]
    }
  ) {}

  static create(
    input: RunWorkflowJobInput,
    options: { readonly executors: WorkflowNodeExecutorRegistry }
  ): WorkflowRunSession {
    const { runtime, job } = input
    const signal = input.signal ?? new AbortController().signal
    const workflow = requireWorkflow(runtime.sixb.workflows.getById(job.workflowId), job)
    const valueTypesById = runtime.ontology.getValueTypesById()

    throwIfAborted(signal)

    const workflowInput = validateWorkflowInput({
      workflow,
      value: job.input ?? {},
      valueTypesById,
    })
    const workflowInputSnapshot = snapshotWorkflowInput({
      workflow,
      value: workflowInput,
      valueTypesById,
    })
    const state: WorkflowExecutionState = {
      workflowInput,
      current: workflowInput,
      currentSnapshot: workflowInputSnapshot,
      steps: {},
      recorded: { input: workflowInputSnapshot, steps: {} },
    }
    const recorder = new WorkflowRunRecorder({
      projectId: runtime.projectId,
      workflow,
      runId: job.id,
      workflowRuns: runtime.workflowRuns,
      observer: input.observer ?? noopWorkflowRunObserver,
      alreadyStarted: true,
      execution: job.execution,
    })
    const logSession = resolveLoggingService(runtime.projectId, runtime.logging).startExecution({
      kind: "workflow",
      id: job.id,
    })

    return new WorkflowRunSession({
      runtime,
      job,
      workflow,
      signal,
      logSession,
      valueTypesById,
      workflowInputSnapshot,
      state,
      recorder,
      runner: new WorkflowNodeRunner({
        recorder,
        executors: options.executors,
      }),
      onRunFailed: input.onRunFailed,
    })
  }

  /**
   * Restore a run this delivery claimed after an earlier execution left it running, or one a retry
   * queued again: either goes on from its node runs, the retried one at the node that failed.
   */
  static async recoverRunning(
    input: RunWorkflowJobInput | RunWorkflowResumeJobInput,
    options: { readonly executors: WorkflowNodeExecutorRegistry }
  ): Promise<WorkflowRunSession> {
    const { runtime, job } = input
    const signal = input.signal ?? new AbortController().signal
    const workflow = requireWorkflow(runtime.sixb.workflows.getById(job.workflowId), job)
    const valueTypesById = runtime.ontology.getValueTypesById()
    throwIfAborted(signal)

    const run = await requireWorkflowRun({
      workflowRuns: runtime.workflowRuns,
      projectId: runtime.projectId,
      workflowId: workflow.id,
      id: job.id,
    })
    if (run.workflowId !== workflow.id || run.status !== "running") {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Workflow run '${job.id}' is not a running '${workflow.id}' execution.`,
        { details: { workflowId: workflow.id, runId: job.id } }
      )
    }

    const listed = await runtime.workflowRuns.nodes.list({
      projectId: runtime.projectId,
      workflowRunId: run.id,
      order: "asc",
    })
    const definition = {
      workflowRuns: runtime.workflowRuns,
      projectId: runtime.projectId,
      run,
      definitionHash: job.definitionHash,
    }
    const { recovery, state } = await unlessNewerRelease(definition, async () => {
      assertStartedNodesUnchanged({ workflow, workflowRunId: run.id, nodeRuns: listed.nodes })

      const recovery = analyzeRunningWorkflowHistory({
        workflow,
        workflowRunId: run.id,
        nodeRuns: listed.nodes,
      })
      const state = reconstructWorkflowState({
        workflow,
        run,
        nodeRuns: recovery.completed,
        upToNodeIndex: recovery.resumeFromIndex,
        valueTypesById,
      })

      return { recovery, state }
    })

    // The run passed its check: from here it runs on this worker's shape, which it now records.
    if (job.definitionHash && job.definitionHash !== run.definitionHash) {
      await runtime.workflowRuns.recordDefinition({
        projectId: runtime.projectId,
        id: run.id,
        executionToken: job.execution.token,
        definitionHash: job.definitionHash,
      })
    }

    const recorder = new WorkflowRunRecorder({
      projectId: runtime.projectId,
      workflow,
      runId: run.id,
      workflowRuns: runtime.workflowRuns,
      observer: input.observer ?? noopWorkflowRunObserver,
      initialCompletedNodes: recovery.completed,
      initialRunningNode: recovery.running,
      initialRestartNode: recovery.restart,
      alreadyStarted: true,
      execution: job.execution,
    })
    const logSession = resolveLoggingService(runtime.projectId, runtime.logging).startExecution({
      kind: "workflow",
      id: run.id,
    })
    const session = new WorkflowRunSession({
      runtime,
      job,
      workflow,
      signal,
      logSession,
      valueTypesById,
      workflowInputSnapshot: run.input,
      state,
      recorder,
      runner: new WorkflowNodeRunner({ recorder, executors: options.executors }),
      onRunFailed: input.onRunFailed,
    })
    session.resumeFromIndex = recovery.ended ? workflow.nodes.length : recovery.resumeFromIndex
    session.sideEffectBoundaryPassed = listed.nodes.length > 0
    return session
  }

  static async createForResume(
    input: RunWorkflowResumeJobInput,
    options: { readonly executors: WorkflowNodeExecutorRegistry }
  ): Promise<WorkflowRunSession | WorkflowRunResult> {
    const { runtime, job } = input
    const signal = input.signal ?? new AbortController().signal
    const workflow = requireWorkflow(runtime.sixb.workflows.getById(job.workflowId), job)
    const valueTypesById = runtime.ontology.getValueTypesById()
    throwIfAborted(signal)
    const run = await requireWorkflowRun({
      workflowRuns: runtime.workflowRuns,
      projectId: runtime.projectId,
      workflowId: workflow.id,
      id: job.id,
    })
    const resumeNode = await requireWorkflowNodeRun({
      workflowRuns: runtime.workflowRuns,
      projectId: runtime.projectId,
      workflowId: workflow.id,
      workflowRunId: run.id,
      id: job.nodeRunId,
    })

    const definition = {
      workflowRuns: runtime.workflowRuns,
      projectId: runtime.projectId,
      run,
      definitionHash: job.definitionHash,
    }
    return unlessNewerRelease(definition, () =>
      WorkflowRunSession.createForNodeResume(input, options, {
        signal,
        workflow,
        valueTypesById,
        run,
        nodeRun: resumeNode,
      })
    )
  }

  private static async createForNodeResume(
    input: RunWorkflowResumeJobInput,
    options: { readonly executors: WorkflowNodeExecutorRegistry },
    context: WorkflowResumeContext
  ): Promise<WorkflowRunSession | WorkflowRunResult> {
    const { workflow, run, nodeRun: resumeNode } = context
    if (resumeNode.nodeType === "intervention") {
      return WorkflowRunSession.createForInterventionResume(input, options, context)
    }
    if (REOPENED_ON_RESUME.has(resumeNode.nodeType) || resumeNode.nodeType === "sleep") {
      return WorkflowRunSession.createForTimedResume(input, options, context)
    }
    if (resumeNode.nodeType !== "agent") {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Workflow node '${resumeNode.id}' of type '${resumeNode.nodeType}' cannot resume a run.`,
        {
          details: {
            workflowId: workflow.id,
            workflowRunId: run.id,
            nodeId: resumeNode.nodeId,
            nodeRunId: resumeNode.id,
          },
        }
      )
    }
    return WorkflowRunSession.createForAgentNodeResume(input, options, context)
  }

  private static async createForInterventionResume(
    input: RunWorkflowResumeJobInput,
    options: { readonly executors: WorkflowNodeExecutorRegistry },
    context: WorkflowResumeContext
  ): Promise<WorkflowRunSession | WorkflowRunResult> {
    const { runtime, job } = input
    const { workflow, valueTypesById, run, nodeRun: waitingNode } = context
    const workflowInterventions = runtime.storage.workflowInterventions

    if (!workflowInterventions) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Workflow '${job.workflowId}' resume requires storage.workflowInterventions.`,
        {
          details: {
            workflowId: job.workflowId,
            workflowRunId: job.id,
            nodeId: waitingNode.nodeId,
            nodeRunId: waitingNode.id,
          },
        }
      )
    }

    const intervention = await requireInterventionForNode({
      storage: workflowInterventions,
      projectId: runtime.projectId,
      workflowId: workflow.id,
      workflowRunId: job.id,
      nodeRun: waitingNode,
    })

    assertResumeMatchesRun({ workflow, job, run, intervention, waitingNode })

    if (run.status === "running") {
      assertHeldByThisDelivery(run, job)
      return WorkflowRunSession.recoverRunning(input, options)
    }

    const nodeRuns = await runtime.workflowRuns.nodes.list({
      projectId: runtime.projectId,
      workflowRunId: job.id,
      order: "asc",
    })

    if (run.status === "succeeded" && waitingNode.status === "succeeded") {
      return completedWorkflowResumeResult(context, nodeRuns.nodes)
    }

    // A delivery older than the run's state: the run ended, or another delivery moved it on.
    if (!waitsOnNode(run, waitingNode.id)) return settledResumeResult(context)

    if (waitingNode.status !== "waiting") {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Workflow node run '${waitingNode.id}' must be waiting to resume.`,
        {
          details: {
            workflowId: workflow.id,
            workflowRunId: run.id,
            nodeId: waitingNode.nodeId,
            nodeRunId: waitingNode.id,
            interventionId: intervention.interventionId,
            interventionRecordId: intervention.id,
          },
        }
      )
    }

    if (intervention.status !== "submitted" || !intervention.response) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Workflow intervention '${intervention.id}' must be submitted to resume.`,
        {
          details: {
            workflowId: workflow.id,
            workflowRunId: run.id,
            nodeId: waitingNode.nodeId,
            nodeRunId: waitingNode.id,
            interventionId: intervention.interventionId,
            interventionRecordId: intervention.id,
          },
        }
      )
    }

    assertStartedNodesUnchanged({ workflow, workflowRunId: run.id, nodeRuns: nodeRuns.nodes })

    const interventionNode = requireInterventionNode(workflow, intervention)
    const submitted = intervention.response
    const response = whereStoredValuesFit(
      { workflowId: workflow.id, workflowRunId: run.id },
      { value: "response", nodeRun: waitingNode },
      () =>
        validateWorkflowInterventionResponse({
          workflowId: workflow.id,
          intervention: interventionNode.intervention,
          value: submitted,
          valueTypesById,
        })
    )
    const responseSnapshot = snapshotWorkflowInterventionResponse({
      workflowId: workflow.id,
      intervention: interventionNode.intervention,
      value: response,
      valueTypesById,
    })
    const responseOutput: Record<string, unknown> = { ...response }
    const state = reconstructWorkflowState({
      workflow,
      run,
      nodeRuns: nodeRuns.nodes,
      upToNodeIndex: intervention.nodeIndex,
      valueTypesById,
    })
    const recorder = new WorkflowRunRecorder({
      projectId: runtime.projectId,
      workflow,
      runId: job.id,
      workflowRuns: runtime.workflowRuns,
      observer: input.observer ?? noopWorkflowRunObserver,
      initialCompletedNodes: nodeRuns.nodes.filter(
        (nodeRun) => nodeRun.nodeIndex < intervention.nodeIndex && isSettled(nodeRun)
      ),
      alreadyStarted: true,
      execution: job.execution,
    })
    const session = WorkflowRunSession.createResumedSession({
      input,
      options,
      context,
      state,
      recorder,
    })
    // The answer is recorded with the resume: a crash between the two would leave a running run
    // with its review still waiting, which no recovery can tell from a broken history.
    const resumed = await resumeWorkflowRun(input, waitingNode, { finish: responseSnapshot })
    if (!resumed) return settledResumeResult(context)
    session.markSideEffectBoundaryPassed()

    if (resumed.node) await recorder.recordFinishedNode(resumed.node)

    state.current = responseOutput
    state.currentSnapshot = responseSnapshot
    state.steps[interventionNode.key] = responseOutput
    state.recorded.steps[interventionNode.key] = responseSnapshot
    session.resumeFromIndex = intervention.nodeIndex + 1

    return session
  }

  private static async createForAgentNodeResume(
    input: RunWorkflowResumeJobInput,
    options: { readonly executors: WorkflowNodeExecutorRegistry },
    context: WorkflowResumeContext
  ): Promise<WorkflowRunSession | WorkflowRunResult> {
    const { runtime, job } = input
    const { workflow, valueTypesById, run, nodeRun } = context
    const execution = await runtime.workflowRuns.agentNodes.getByNodeRunId({
      projectId: runtime.projectId,
      nodeRunId: nodeRun.id,
    })
    if (
      nodeRun.workflowRunId !== run.id ||
      nodeRun.workflowId !== workflow.id ||
      !execution ||
      execution.nodeRunId !== nodeRun.id
    ) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Agent node '${nodeRun.id}' does not belong to workflow run '${run.id}'.`,
        {
          details: {
            workflowId: workflow.id,
            workflowRunId: run.id,
            nodeId: nodeRun.nodeId,
            nodeRunId: nodeRun.id,
            ...(execution ? { agentStepId: nodeRun.nodeId } : {}),
          },
        }
      )
    }
    if (run.status === "running") {
      assertHeldByThisDelivery(run, job)
      return WorkflowRunSession.recoverRunning(input, options)
    }
    const nodeRuns = await runtime.workflowRuns.nodes.list({
      projectId: runtime.projectId,
      workflowRunId: job.id,
      order: "asc",
    })
    if (run.status === "succeeded") {
      return completedWorkflowResumeResult(context, nodeRuns.nodes)
    }
    // A later node run means this resume was already applied; delivering it again changes nothing.
    const latest = nodeRuns.nodes.at(-1)
    if (latest && latest.nodeIndex > nodeRun.nodeIndex) {
      return completedWorkflowResumeResult(context, nodeRuns.nodes, latest.nodeIndex)
    }
    // A delivery older than the run's state: the run ended, or another delivery moved it on.
    if (!waitsOnNode(run, nodeRun.id)) return settledResumeResult(context)
    if (nodeRun.status !== "succeeded") {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Agent node '${nodeRun.id}' must have succeeded to resume its run '${job.id}'.`,
        {
          details: {
            agentStepId: nodeRun.nodeId,
            workflowId: workflow.id,
            workflowRunId: run.id,
            nodeId: nodeRun.nodeId,
            nodeRunId: nodeRun.id,
          },
        }
      )
    }
    if (execution.status !== "succeeded" || !nodeRun.output) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Agent execution '${nodeRun.id}' must have a validated output to resume.`,
        {
          details: {
            agentStepId: nodeRun.nodeId,
            workflowId: workflow.id,
            workflowRunId: run.id,
            nodeId: nodeRun.nodeId,
            nodeRunId: nodeRun.id,
          },
        }
      )
    }
    assertStartedNodesUnchanged({ workflow, workflowRunId: run.id, nodeRuns: nodeRuns.nodes })

    const agentNode = requireAgentNode(workflow, nodeRun)
    const stored = nodeRun.output
    const output = whereStoredValuesFit(
      { workflowId: workflow.id, workflowRunId: run.id },
      { value: "output", nodeRun },
      () =>
        validateWorkflowAgentStepOutput({
          workflowId: workflow.id,
          agentStep: agentNode.agentStep,
          value: stored,
          valueTypesById,
        })
    )
    const state = reconstructWorkflowState({
      workflow,
      run,
      nodeRuns: nodeRuns.nodes,
      upToNodeIndex: nodeRun.nodeIndex,
      valueTypesById,
    })
    const recorder = new WorkflowRunRecorder({
      projectId: runtime.projectId,
      workflow,
      runId: job.id,
      workflowRuns: runtime.workflowRuns,
      observer: input.observer ?? noopWorkflowRunObserver,
      initialCompletedNodes: nodeRuns.nodes.filter(
        (completed) => completed.nodeIndex <= nodeRun.nodeIndex && isSettled(completed)
      ),
      alreadyStarted: true,
      execution: job.execution,
    })
    const session = WorkflowRunSession.createResumedSession({
      input,
      options,
      context,
      state,
      recorder,
    })
    const resumed = await resumeWorkflowRun(input, nodeRun)
    if (!resumed) return settledResumeResult(context)
    session.markSideEffectBoundaryPassed()
    const outputRecord: Record<string, unknown> = { ...output }
    state.current = outputRecord
    state.currentSnapshot = nodeRun.output
    state.steps[agentNode.key] = outputRecord
    state.recorded.steps[agentNode.key] = nodeRun.output
    session.resumeFromIndex = nodeRun.nodeIndex + 1
    return session
  }

  /**
   * Resumes a run whose wait ended: a sleep that is over, a step whose next attempt is due, or a
   * node whose children may have ended. The run and its node move on in one transaction, so a run
   * that is running again never has its node left waiting: the sleep has succeeded, or the node
   * runs again, the step its next attempt, a child node to look at its children.
   */
  private static async createForTimedResume(
    input: RunWorkflowResumeJobInput,
    options: { readonly executors: WorkflowNodeExecutorRegistry },
    context: WorkflowResumeContext
  ): Promise<WorkflowRunSession | WorkflowRunResult> {
    const { runtime, job } = input
    const { workflow, valueTypesById, run, nodeRun } = context

    if (run.status === "running") {
      assertHeldByThisDelivery(run, job)
      return WorkflowRunSession.recoverRunning(input, options)
    }

    // A delivery older than the run's state: the run ended, cancelled for one, or moved on.
    if (!waitsOnNode(run, nodeRun.id)) return settledResumeResult(context)

    const nodeRuns = await runtime.workflowRuns.nodes.list({
      projectId: runtime.projectId,
      workflowRunId: job.id,
      order: "asc",
    })

    // The sleep or step it waits on included: a deploy may have moved what the run already did.
    assertStartedNodesUnchanged({ workflow, workflowRunId: run.id, nodeRuns: nodeRuns.nodes })

    const sleeps = nodeRun.nodeType === "sleep"
    const state = reconstructWorkflowState({
      workflow,
      run,
      nodeRuns: nodeRuns.nodes,
      upToNodeIndex: nodeRun.nodeIndex,
      valueTypesById,
    })
    const completedBefore = nodeRuns.nodes.filter(
      (completed) => completed.nodeIndex < nodeRun.nodeIndex && isSettled(completed)
    )

    // The node moves with the run: a running run never has its sleep or its step left waiting.
    const resumed = await resumeWorkflowRun(
      input,
      nodeRun,
      sleeps ? { finish: undefined } : { reopen: true }
    )
    if (!resumed?.node) return settledResumeResult(context)

    const recorder = new WorkflowRunRecorder({
      projectId: runtime.projectId,
      workflow,
      runId: job.id,
      workflowRuns: runtime.workflowRuns,
      observer: input.observer ?? noopWorkflowRunObserver,
      initialCompletedNodes: completedBefore,
      ...(sleeps ? {} : { initialRunningNode: resumed.node }),
      alreadyStarted: true,
      execution: job.execution,
    })
    const session = WorkflowRunSession.createResumedSession({
      input,
      options,
      context,
      state,
      recorder,
    })
    session.markSideEffectBoundaryPassed()
    session.resumeFromIndex = sleeps ? nodeRun.nodeIndex + 1 : nodeRun.nodeIndex

    if (sleeps) await recorder.recordFinishedNode(resumed.node)

    return session
  }

  private static createResumedSession(input: {
    readonly input: RunWorkflowResumeJobInput
    readonly options: { readonly executors: WorkflowNodeExecutorRegistry }
    readonly context: WorkflowResumeContext
    readonly state: WorkflowExecutionState
    readonly recorder: WorkflowRunRecorder
  }): WorkflowRunSession {
    const { runtime, job } = input.input
    const { signal, workflow, valueTypesById, run } = input.context
    const logSession = resolveLoggingService(runtime.projectId, runtime.logging).startExecution({
      kind: "workflow",
      id: job.id,
    })
    return new WorkflowRunSession({
      runtime,
      job,
      workflow,
      signal,
      logSession,
      valueTypesById,
      workflowInputSnapshot: run.input,
      state: input.state,
      recorder: input.recorder,
      runner: new WorkflowNodeRunner({
        recorder: input.recorder,
        executors: input.options.executors,
      }),
      onRunFailed: input.input.onRunFailed,
    })
  }

  private resumeFromIndex = 0

  async announceStarted(run: WorkflowRunRecord): Promise<void> {
    await this.dependencies.recorder.announceStarted(run)
  }

  async runAllNodes(): Promise<WorkflowRunRecord | null> {
    return this.runNodesFrom(this.resumeFromIndex)
  }

  async runNodesFrom(startIndex: number): Promise<WorkflowRunRecord | null> {
    for (
      let nodeIndex = startIndex;
      nodeIndex < this.dependencies.workflow.nodes.length;
      nodeIndex++
    ) {
      const node = this.dependencies.workflow.nodes[nodeIndex]
      if (!node) {
        continue
      }

      throwIfAborted(this.dependencies.signal)

      const result = await this.dependencies.runner.runNode({
        node,
        nodeIndex,
        context: {
          runtime: this.dependencies.runtime,
          workflow: this.dependencies.workflow,
          job: this.dependencies.job,
          valueTypesById: this.dependencies.valueTypesById,
          signal: this.dependencies.signal,
          logSession: this.dependencies.logSession,
          state: this.dependencies.state,
          markSideEffectBoundaryPassed: () => this.markSideEffectBoundaryPassed(),
        },
      })

      if (result.status === "waiting") {
        return result.run
      }

      // An `.endIf()` held: the nodes after it do not run.
      if (result.status === "ended") return null
    }

    return null
  }

  async finishSucceeded(): Promise<WorkflowRunResult> {
    const run = await this.finishWorkflowRun()

    return {
      id: this.dependencies.job.id,
      workflowId: this.dependencies.workflow.id,
      status: "succeeded",
      run,
      nodes: this.dependencies.recorder.completedNodes,
      steps: this.dependencies.state.steps,
    }
  }

  finishWaiting(run: WorkflowRunRecord): WorkflowRunResult {
    return {
      id: this.dependencies.job.id,
      workflowId: this.dependencies.workflow.id,
      status: "waiting",
      run,
      nodes: this.dependencies.recorder.completedNodes,
      steps: this.dependencies.state.steps,
    }
  }

  async finishAfterError(error: unknown): Promise<void> {
    const status = statusForFailure(this.dependencies.signal, error)
    if (!this.dependencies.recorder.hasStarted || this.dependencies.recorder.hasFinished) {
      return
    }

    const at = new Date()
    const activeNodeRunId = this.dependencies.recorder.activeNodeId
    const failureCode = status === "cancelled" ? "runtime.cancelled" : "internal.unexpected"
    const failure = captureSixbFailure(error, {
      allowedCodes: WORKFLOW_RUN_FAILURE_CODES,
      defaultCode: failureCode,
      details: {
        workflowId: this.dependencies.workflow.id,
        workflowRunId: this.dependencies.job.id,
        ...(activeNodeRunId ? { nodeRunId: activeNodeRunId } : {}),
      },
      at,
    })
    await this.dependencies.recorder.finishActiveNodeAfterError({
      status,
      error: failure,
    })

    await this.finishWorkflowRunAfterError({
      reportedError: unwrapWorkflowNodeFailure(error),
      failure,
      status,
    })
  }

  flushLogs(): Promise<void> {
    return this.dependencies.logSession.flush()
  }

  private async runHasEnded(): Promise<boolean> {
    const run = await this.dependencies.runtime.workflowRuns
      .getById({ projectId: this.dependencies.runtime.projectId, id: this.dependencies.job.id })
      .catch(() => null)

    return run?.status === "succeeded" || run?.status === "failed" || run?.status === "cancelled"
  }

  private markSideEffectBoundaryPassed(): void {
    this.sideEffectBoundaryPassed = true
  }

  private async finishWorkflowRun(): Promise<WorkflowRunRecord> {
    // Checked before the write, however the run ends, a recovered `.endIf()` after a deploy
    // included: an output that does not fit its declaration fails the run, naming the node.
    const output = this.runOutput()

    try {
      return await this.dependencies.recorder.finishRunSucceeded(output)
    } catch (error) {
      if (this.sideEffectBoundaryPassed) {
        throw createWorkflowBookkeepingError({
          workflowId: this.dependencies.workflow.id,
          runId: this.dependencies.job.id,
          cause: error,
        })
      }
      throw error
    }
  }

  /** The output the run ends with, or the node failure of the node it comes from. */
  private runOutput(): WorkflowIOSnapshot {
    try {
      return currentRunOutput(this.dependencies).snapshot
    } catch (error) {
      if (!(error instanceof WorkflowValidationError)) throw error

      const { workflow, job } = this.dependencies
      throw workflowNodeFailure(error, {
        node: outputNode(workflow, this.dependencies.recorder.completedNodes),
        context: { workflow, job },
      })
    }
  }

  private async finishWorkflowRunAfterError(input: {
    readonly reportedError: unknown
    readonly failure: SixbFailure<WorkflowRunFailureCode>
    readonly status: "failed" | "cancelled"
  }): Promise<void> {
    const finishError = await this.dependencies.recorder
      .finishRunAfterError({
        status: input.status,
        error: input.failure,
        onTransition:
          input.status === "failed"
            ? (run) => this.dependencies.onRunFailed?.(input.reportedError, run, input.failure)
            : undefined,
      })
      .then(() => null)
      .catch((error: unknown) => error)

    // A run cancelled under this execution already ended: the refused write is the cancel's fence.
    if (finishError && (await this.runHasEnded())) return

    if (finishError && this.sideEffectBoundaryPassed) {
      throw createWorkflowBookkeepingError({
        workflowId: this.dependencies.workflow.id,
        runId: this.dependencies.job.id,
        cause: finishError,
      })
    }
  }
}

/**
 * A running run is this delivery's to recover only when its own claim took it. Otherwise another
 * delivery resumed it after this one looked, and holds it: this one comes back once it is released.
 */
function assertHeldByThisDelivery(
  run: WorkflowRunRecord,
  job: Pick<WorkflowJob, "execution">
): void {
  if (run.execution && run.execution.token === job.execution.token) return

  throw new RunOwnedElsewhereError(run.id, run.execution?.queueLeaseExpiresAt ?? new Date())
}

/** A resume that found the run already taken up: what the run is now, with nothing done. */
function settledResumeResult(context: WorkflowResumeContext): WorkflowRunResult {
  return {
    id: context.run.id,
    workflowId: context.workflow.id,
    status: context.run.status,
    run: context.run,
    nodes: [],
    steps: {},
  }
}

/** The run as an earlier delivery of this resume left it, with steps up to `upToNodeIndex`. */
function completedWorkflowResumeResult(
  context: WorkflowResumeContext,
  nodeRuns: readonly WorkflowNodeRunRecord[],
  upToNodeIndex = context.workflow.nodes.length
): WorkflowRunResult {
  const { workflow, run, valueTypesById } = context
  return {
    id: run.id,
    workflowId: workflow.id,
    status: run.status,
    run,
    nodes: nodeRuns,
    steps: reconstructWorkflowState({
      workflow,
      run,
      nodeRuns,
      upToNodeIndex,
      valueTypesById,
    }).steps,
  }
}

/**
 * What the node a run waited on becomes as the run resumes: finished, with a review's answer or as
 * a sleep that is over, or running again, for a step's next attempt. An agent step's node finished
 * already, and is left as it is.
 */
type NodeOnResume = { readonly finish: WorkflowIOSnapshot | undefined } | { readonly reopen: true }

/**
 * Takes the waiting run for this execution, on the shape it was just checked against, and moves the
 * node it waited on as `onResume` says in the same transaction. Two deliveries of one wake both get here: the one that loses finds the run
 * held, and comes back once it is released, or finds it moved on, and stops.
 */
async function resumeWorkflowRun(
  input: RunWorkflowResumeJobInput,
  nodeRun: WorkflowNodeRunRecord,
  onResume?: NodeOnResume
): Promise<{ readonly run: WorkflowRunRecord; readonly node?: WorkflowNodeRunRecord } | null> {
  const { runtime, job } = input

  return runtime.storage.transaction(async (tx) => {
    const runs = tx.workflowRuns
    if (!runs) throw new Error("[SixbWorkflowWorker] Workflow storage disappeared during a resume.")

    const resumed = await runs.resume({
      projectId: runtime.projectId,
      id: job.id,
      nodeRunId: nodeRun.id,
      execution: job.execution,
      definitionHash: job.definitionHash,
    })
    if (resumed.outcome === "held") throw new RunOwnedElsewhereError(job.id, resumed.ownedUntil)
    if (resumed.outcome !== "resumed") return null
    if (onResume === undefined) return { run: resumed.run }

    const node =
      "reopen" in onResume
        ? await runs.nodes.resume({
            projectId: runtime.projectId,
            id: nodeRun.id,
            executionToken: job.execution.token,
          })
        : await runs.nodes.finish({
            projectId: runtime.projectId,
            id: nodeRun.id,
            status: "succeeded",
            output: onResume.finish,
            executionToken: job.execution.token,
          })

    return { run: resumed.run, node }
  })
}

function requireWorkflow(
  workflow: WorkflowDefinition | null,
  job: { readonly id: string; readonly workflowId: string }
): WorkflowDefinition {
  if (!workflow) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Unknown workflow '${job.workflowId}'.`,
      { details: { workflowId: job.workflowId, runId: job.id } }
    )
  }

  return workflow
}

/**
 * The review the node waits on: the one its attempt asked for. A node a retry restarted asked for
 * one on each attempt; one an older version parked asked for one under an id of its own, alone.
 */
async function requireInterventionForNode(input: {
  readonly storage: WorkflowInterventionStorage
  readonly projectId: string
  readonly workflowId: string
  readonly workflowRunId: string
  readonly nodeRun: WorkflowNodeRunRecord
}): Promise<WorkflowInterventionRecord> {
  const { nodeRun } = input
  const asked = await input.storage.getById({
    projectId: input.projectId,
    id: workflowInterventionRecordId(input.workflowRunId, nodeRun.nodeIndex, nodeRun.attempt),
  })
  if (asked?.nodeRunId === nodeRun.id) return asked

  const result = await input.storage.list({
    projectId: input.projectId,
    nodeRunId: nodeRun.id,
    limit: 2,
  })
  const intervention = result.interventions[0]
  if (!intervention || result.total !== 1) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow node '${nodeRun.id}' must reference exactly one intervention.`,
      {
        details: {
          workflowId: input.workflowId,
          workflowRunId: input.workflowRunId,
          nodeRunId: nodeRun.id,
        },
      }
    )
  }
  return intervention
}

async function requireWorkflowRun(input: {
  readonly workflowRuns: WorkflowRunStorage
  readonly projectId: string
  readonly workflowId: string
  readonly id: string
}): Promise<WorkflowRunRecord> {
  const run = await input.workflowRuns.getById({
    projectId: input.projectId,
    id: input.id,
  })

  if (!run) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow run '${input.id}' not found.`,
      { details: { workflowId: input.workflowId, runId: input.id } }
    )
  }

  return run
}

async function requireWorkflowNodeRun(input: {
  readonly workflowRuns: WorkflowRunStorage
  readonly projectId: string
  readonly workflowId: string
  readonly workflowRunId: string
  readonly id: string
}): Promise<WorkflowNodeRunRecord> {
  const node = await input.workflowRuns.nodes.getById({
    projectId: input.projectId,
    id: input.id,
  })

  if (!node) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow node run '${input.id}' not found.`,
      {
        details: {
          workflowId: input.workflowId,
          workflowRunId: input.workflowRunId,
          nodeRunId: input.id,
        },
      }
    )
  }

  return node
}

function assertResumeMatchesRun(input: {
  readonly workflow: WorkflowDefinition
  readonly job: { readonly id: string; readonly workflowId: string }
  readonly run: WorkflowRunRecord
  readonly intervention: WorkflowInterventionRecord
  readonly waitingNode: WorkflowNodeRunRecord
}): void {
  if (input.run.workflowId !== input.workflow.id || input.job.workflowId !== input.workflow.id) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow resume job for '${input.job.workflowId}' does not match run '${input.run.workflowId}'.`,
      { details: { workflowId: input.job.workflowId, runId: input.job.id } }
    )
  }

  if (
    input.intervention.workflowId !== input.workflow.id ||
    input.intervention.workflowRunId !== input.job.id
  ) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow intervention '${input.intervention.id}' does not match run '${input.job.id}'.`,
      {
        details: {
          workflowId: input.workflow.id,
          workflowRunId: input.job.id,
          nodeRunId: input.intervention.nodeRunId,
          interventionId: input.intervention.interventionId,
          interventionRecordId: input.intervention.id,
        },
      }
    )
  }

  if (
    input.waitingNode.workflowId !== input.workflow.id ||
    input.waitingNode.workflowRunId !== input.job.id ||
    input.waitingNode.id !== input.intervention.nodeRunId
  ) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow node run '${input.waitingNode.id}' does not match intervention '${input.intervention.id}'.`,
      {
        details: {
          workflowId: input.workflow.id,
          workflowRunId: input.job.id,
          nodeId: input.waitingNode.nodeId,
          nodeRunId: input.waitingNode.id,
          interventionId: input.intervention.interventionId,
          interventionRecordId: input.intervention.id,
        },
      }
    )
  }
}

function requireInterventionNode(
  workflow: WorkflowDefinition,
  intervention: WorkflowInterventionRecord
): WorkflowInterventionNodeDefinition {
  const node = workflow.nodes[intervention.nodeIndex]

  if (
    !node ||
    node.type !== "intervention" ||
    node.id !== intervention.nodeId ||
    node.key !== intervention.nodeKey
  ) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${workflow.id}' does not contain intervention node '${intervention.nodeId}' at index ${intervention.nodeIndex}.`,
      {
        details: {
          workflowId: workflow.id,
          workflowRunId: intervention.workflowRunId,
          nodeId: intervention.nodeId,
          nodeRunId: intervention.nodeRunId,
          interventionId: intervention.interventionId,
          interventionRecordId: intervention.id,
        },
      }
    )
  }

  return node
}

function requireAgentNode(
  workflow: WorkflowDefinition,
  nodeRun: WorkflowNodeRunRecord
): WorkflowAgentNodeDefinition {
  const node = workflow.nodes[nodeRun.nodeIndex]
  if (
    !node ||
    node.type !== "agent" ||
    node.id !== nodeRun.nodeId ||
    node.key !== nodeRun.nodeKey
  ) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${workflow.id}' does not contain agent node '${nodeRun.nodeId}' at index ${nodeRun.nodeIndex}.`,
      {
        details: {
          workflowId: workflow.id,
          workflowRunId: nodeRun.workflowRunId,
          nodeId: nodeRun.nodeId,
          nodeRunId: nodeRun.id,
        },
      }
    )
  }
  return node
}

function reconstructWorkflowState(input: {
  readonly workflow: WorkflowDefinition
  readonly run: WorkflowRunRecord
  readonly nodeRuns: readonly WorkflowNodeRunRecord[]
  readonly upToNodeIndex: number
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): WorkflowExecutionState {
  const workflowInput = whereStoredValuesFit(
    { workflowId: input.workflow.id, workflowRunId: input.run.id },
    { value: "input" },
    () =>
      validateWorkflowInput({
        workflow: input.workflow,
        value: input.run.input,
        valueTypesById: input.valueTypesById,
      })
  )
  const state: WorkflowExecutionState = {
    workflowInput,
    current: workflowInput,
    currentSnapshot: input.run.input,
    steps: {},
    recorded: { input: input.run.input, steps: {} },
  }
  const nodeRunsByIndex = new Map(input.nodeRuns.map((nodeRun) => [nodeRun.nodeIndex, nodeRun]))

  for (let nodeIndex = 0; nodeIndex < input.upToNodeIndex; nodeIndex++) {
    const node = input.workflow.nodes[nodeIndex]
    const nodeRun = nodeRunsByIndex.get(nodeIndex)

    // A run that ended at an `.endIf()` has no node after it.
    const previous = nodeRunsByIndex.get(nodeIndex - 1)
    if (previous?.nodeType === "end" && previous.status === "succeeded") break

    if (!node || !nodeRun) {
      throw createSixbError(
        "internal.unexpected",
        `[SixbWorkflowWorker] Workflow run '${input.run.id}' is missing node run at index ${nodeIndex}.`,
        {
          details: {
            workflowId: input.workflow.id,
            workflowRunId: input.run.id,
            ...(node ? { nodeId: node.id } : {}),
          },
        }
      )
    }

    applyCompletedNodeToState({
      workflowId: input.workflow.id,
      node,
      nodeRun,
      state,
      valueTypesById: input.valueTypesById,
    })
  }

  return state
}

function applyCompletedNodeToState(input: {
  readonly workflowId: string
  readonly node: WorkflowNodeDefinition
  readonly nodeRun: WorkflowNodeRunRecord
  readonly state: WorkflowExecutionState
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): void {
  // A skipped node leaves the state as it was: its key stays undefined, the current output too.
  if (input.nodeRun.status === "skipped") return

  if (input.nodeRun.status !== "succeeded") {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow node run '${input.nodeRun.id}' must be succeeded to reconstruct workflow state.`,
      {
        details: {
          workflowId: input.workflowId,
          workflowRunId: input.nodeRun.workflowRunId,
          nodeId: input.nodeRun.nodeId,
          nodeRunId: input.nodeRun.id,
        },
      }
    )
  }

  const stateOutput = whereStoredValuesFit(
    { workflowId: input.workflowId, workflowRunId: input.nodeRun.workflowRunId },
    { value: input.node.type === "intervention" ? "response" : "output", nodeRun: input.nodeRun },
    () => restoreCompletedNodeOutput(input)
  )
  if (!stateOutput) return

  input.state.current = stateOutput
  input.state.currentSnapshot = input.nodeRun.output ?? {}

  // An end node is the run's last: as when it ran, nothing reads its output from `steps`.
  if (input.node.type === "end") return

  input.state.steps[input.node.key] = stateOutput
  input.state.recorded.steps[input.node.key] = input.nodeRun.output ?? {}
}

function restoreCompletedNodeOutput(input: {
  readonly workflowId: string
  readonly node: WorkflowNodeDefinition
  readonly nodeRun: WorkflowNodeRunRecord
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}): Record<string, unknown> | null {
  const output = input.nodeRun.output ?? {}

  switch (input.node.type) {
    case "action":
    case "sleep":
      return null
    case "end":
    case "forEach":
      // What the run ends with; a declared output was checked when the node recorded it.
      return { ...output }
    case "workflow":
      return input.node.workflow.output === undefined
        ? { ...output }
        : {
            ...validateWorkflowOutput({
              workflowId: input.node.workflow.id,
              output: input.node.workflow.output,
              value: output,
              valueTypesById: input.valueTypesById,
            }),
          }
    case "step":
      return {
        ...validateWorkflowStepOutput({
          workflowId: input.workflowId,
          step: input.node.step,
          value: output,
          valueTypesById: input.valueTypesById,
        }),
      }
    case "agent":
      return {
        ...validateWorkflowAgentStepOutput({
          workflowId: input.workflowId,
          agentStep: input.node.agentStep,
          value: output,
          valueTypesById: input.valueTypesById,
        }),
      }
    case "intervention":
      return {
        ...validateWorkflowInterventionResponse({
          workflowId: input.workflowId,
          intervention: input.node.intervention,
          value: output,
          valueTypesById: input.valueTypesById,
        }),
      }
  }
}

function analyzeRunningWorkflowHistory(input: {
  readonly workflow: WorkflowDefinition
  readonly workflowRunId: string
  readonly nodeRuns: readonly WorkflowNodeRunRecord[]
}): {
  readonly completed: readonly WorkflowNodeRunRecord[]
  readonly running?: WorkflowNodeRunRecord
  /** The node a retry restarts: the run's last, which failed or was cancelled. */
  readonly restart?: WorkflowNodeRunRecord
  readonly resumeFromIndex: number
  readonly ended: boolean
} {
  const completed: WorkflowNodeRunRecord[] = []
  let running: WorkflowNodeRunRecord | undefined
  let restart: WorkflowNodeRunRecord | undefined

  for (let index = 0; index < input.nodeRuns.length; index++) {
    const { nodeRun } = requireWorkflowHistoryEntry({
      workflow: input.workflow,
      workflowRunId: input.workflowRunId,
      node: input.workflow.nodes[index],
      nodeRun: input.nodeRuns[index],
      expectedIndex: index,
    })

    if (isSettled(nodeRun)) {
      completed.push(nodeRun)
      continue
    }

    const isLatestHistoryEntry = index === input.nodeRuns.length - 1
    if (nodeRun.status === "running" && isLatestHistoryEntry) {
      running = nodeRun
      continue
    }

    // A node a retry asked to restart. One that failed without it, under an execution that died
    // before failing the run, is not retried here: the run ends, as it always did.
    const ended = nodeRun.status === "failed" || nodeRun.status === "cancelled"
    if (ended && nodeRun.restartRequestedAt !== undefined && isLatestHistoryEntry) {
      restart = nodeRun
      continue
    }

    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Running workflow '${input.workflow.id}' has an unrecoverable node '${nodeRun.id}' in status '${nodeRun.status}'.`,
      {
        details: {
          workflowId: input.workflow.id,
          workflowRunId: input.workflowRunId,
          nodeId: nodeRun.nodeId,
          nodeRunId: nodeRun.id,
        },
      }
    )
  }

  const resumeFromIndex = running?.nodeIndex ?? restart?.nodeIndex ?? completed.length
  const last = completed.at(-1)
  return {
    completed,
    ...(running ? { running } : {}),
    ...(restart ? { restart } : {}),
    resumeFromIndex,
    ended: !running && !restart && last?.nodeType === "end" && last.status === "succeeded",
  }
}

/**
 * The node a run's output comes from: the last one that ran and returned an output, or the
 * workflow's last node for a run that ends with its input.
 */
function outputNode(
  workflow: WorkflowDefinition,
  completed: readonly WorkflowNodeRunRecord[]
): WorkflowNodeDefinition {
  const returned = [...completed]
    .reverse()
    .find(
      (nodeRun) =>
        nodeRun.status === "succeeded" &&
        nodeRun.nodeType !== "action" &&
        nodeRun.nodeType !== "sleep"
    )
  const node = workflow.nodes[returned?.nodeIndex ?? workflow.nodes.length - 1]
  if (!node) throw new Error(`[SixbWorkflowWorker] Workflow '${workflow.id}' has no node.`)
  return node
}

/** A node the run is done with: it ran to its end, or its condition was false. */
function isSettled(nodeRun: WorkflowNodeRunRecord): boolean {
  return nodeRun.status === "succeeded" || nodeRun.status === "skipped"
}

function requireWorkflowHistoryEntry(input: {
  readonly workflow: WorkflowDefinition
  readonly workflowRunId: string
  readonly node: WorkflowNodeDefinition | undefined
  readonly nodeRun: WorkflowNodeRunRecord | undefined
  readonly expectedIndex: number
}): {
  readonly node: WorkflowNodeDefinition
  readonly nodeRun: WorkflowNodeRunRecord
} {
  const { workflow, workflowRunId, node, nodeRun, expectedIndex } = input
  if (!node || !nodeRun) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${workflow.id}' has an incomplete node history at index ${expectedIndex}.`,
      {
        details: {
          workflowId: workflow.id,
          workflowRunId,
          ...(node ? { nodeId: node.id } : {}),
          ...(nodeRun ? { nodeRunId: nodeRun.id } : {}),
        },
      }
    )
  }

  const mismatch = [
    { field: "nodeIndex", actual: nodeRun.nodeIndex, expected: expectedIndex },
    { field: "workflowId", actual: nodeRun.workflowId, expected: workflow.id },
    { field: "nodeType", actual: nodeRun.nodeType, expected: node.type },
    { field: "nodeId", actual: nodeRun.nodeId, expected: node.id },
    { field: "nodeKey", actual: nodeRun.nodeKey, expected: node.key },
  ].find(({ actual, expected }) => actual !== expected)

  if (mismatch) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbWorkflowWorker] Workflow '${workflow.id}' node history has ${mismatch.field} '${mismatch.actual}' at index ${expectedIndex}; expected '${mismatch.expected}'.`,
      {
        details: {
          workflowId: workflow.id,
          workflowRunId,
          nodeId: node.id,
          nodeRunId: nodeRun.id,
        },
      }
    )
  }

  return { node, nodeRun }
}

function createWorkflowBookkeepingError(input: {
  readonly workflowId: string
  readonly runId: string
  readonly cause: unknown
}): Error {
  return createSixbError(
    "internal.unexpected",
    `[SixbWorkflowWorker] Workflow '${input.workflowId}' executed side effects, but failed to finalize workflow run '${input.runId}'. The workflow state may need repair.`,
    {
      cause: input.cause,
      details: { workflowId: input.workflowId, runId: input.runId },
    }
  )
}
