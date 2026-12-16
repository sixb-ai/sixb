import {
  type AgentExecutionEnvironment,
  type AgentToolCaller,
  createWorkflowAgentNodeEnvironment,
  isLostExecution,
  prepareAgentModel,
  type ResolvedAgentExecutionPlan,
  runWorkflowAgentNode,
  toAgentExecutionFailure,
  type WorkflowAgentFailurePhase,
  WorkflowAgentNodeExecutionError,
  workflowInputToolAttachments,
} from "@sixb/agent"
import {
  type AgentMessagePart,
  AgentToolPublicError,
  type AgentToolRunInfo,
  type Logger,
  type SixbFailure,
  type ValueType,
  type WorkflowDefinition,
} from "@sixb/core"
import { bindAgentModelExecution } from "@sixb/core/internal/agent-execution"
import {
  bindAgentWebSearch,
  measuringAgentContextTokenRates,
  openWorkflowAgentNodeSession,
  readAgentContextTokenRates,
  renderAgentRunOntologyDocs,
  resolveAgentPropertyClearance,
  runAgentTool,
  type WorkflowAgentNodeSession,
} from "@sixb/core/internal/agents"
import { reportRunFailure } from "@sixb/core/internal/error-reporting"
import {
  createSixbError,
  isSixbError,
  summarizeErrorMessage,
  toSixbFailure,
} from "@sixb/core/internal/errors"
import { resolveLoggingService } from "@sixb/core/internal/logging"
import {
  type AiModelCallRecorder,
  ModelUsageRecordingError,
  resolveLanguageModel,
} from "@sixb/core/internal/model-execution"
import type { WorkflowAgentNodeDefinition, WorkflowIOSnapshot } from "@sixb/core/internal/workflows"
import { createWorkflowNodeFailure, workflowAgentStepActorId } from "@sixb/core/internal/workflows"
import type {
  AgentRunFinishReason,
  ExecutionRecord,
  ReadonlyJsonObject,
  WorkflowAgentNodeRunRecord,
  WorkflowNodeRunRecord,
  WorkflowRunFailureCode,
  WorkflowRunRecord,
  WorkflowRunStorage,
} from "@sixb/core/storage"
import { AGENT_RUN_FAILURE_CODES, WORKFLOW_RUN_FAILURE_CODES } from "@sixb/core/storage"
import { isPermanentAgentPreparationError } from "./delivery-policy"
import { createAgentExecutionContext } from "./execution-context"
import { resolveWorkflowAgentStepPlan } from "./run-plan"
import { workflowStepSandbox } from "./run-sandboxes"
import type { AgentRunnerContext, AgentWorkerContext, AgentWorkerHost } from "./types"

export interface ExecuteWorkflowAgentNodeInput {
  readonly context: AgentWorkerContext
  readonly host: AgentWorkerHost
  /** The node as the worker's claim took it, running under the claim's token. */
  readonly node: WorkflowAgentNodeRunRecord
  /** The worker's stop, or its lease on the node lost. */
  readonly signal: AbortSignal
  readonly onDetachedTeardown: (teardown: Promise<void>) => void
  /** Set past the node's attempts: it runs nothing, and ends failed with this. */
  readonly givenUp?: Error
  /** The node's last attempt: a preparation that fails now ends it, as it is not tried again. */
  readonly lastAttempt: boolean
}

interface WorkflowAgentNodeRecords {
  readonly runs: WorkflowRunStorage
  readonly executionRecord: WorkflowAgentNodeRunRecord
  readonly nodeRun: WorkflowNodeRunRecord
  readonly workflowRun: WorkflowRunRecord
}

interface WorkflowAgentNodeExecutionContext extends WorkflowAgentNodeRecords {
  readonly workflow: WorkflowDefinition
  readonly node: WorkflowAgentNodeDefinition
  readonly actorId: string
  readonly durableExecution: ExecutionRecord
  readonly valueTypesById: ReadonlyMap<string, ValueType>
}

export async function executeWorkflowAgentNode(
  input: ExecuteWorkflowAgentNodeInput
): Promise<void> {
  const loaded = await loadWorkflowAgentNodeExecution(input)
  if (!loaded) return

  const { context, signal } = input
  const { executionRecord, nodeRun } = loaded
  // Preparation belongs to the claimed attempt too, so its failures durably finish the step and
  // its workflow under the claim's token.
  const session = await openWorkflowAgentNodeSession(
    {
      projectId: context.id,
      storage: context.storage,
      broker: input.host.broker,
      events: input.host.events,
      security: input.host.definitions.security,
    },
    { node: executionRecord, nodeRun }
  )
  const reserved = session.node
  let usageRecorder: AiModelCallRecorder | undefined

  let environment: AgentExecutionEnvironment | null = null
  let modelId = reserved.modelId
  let totalNodes: number | undefined
  let preparationComplete = false
  const turnSignal = AbortSignal.any([signal, session.cancelled])
  // The step's project tools log here, as the step.
  const logs = resolveLoggingService(context.id, input.host.logging).startExecution({
    kind: "agent",
    id: nodeRun.id,
  })
  // Fires when the node ends, however it ends: its tools' model calls must not outlive it.
  const ended = new AbortController()

  try {
    if (input.givenUp) {
      // Ends as any failed node does, announced with its place in the workflow.
      totalNodes = input.host.definitions.workflows.getById(nodeRun.workflowId)?.nodes.length
      throw input.givenUp
    }
    const { workflow, node, actorId, durableExecution, valueTypesById } =
      await resolveWorkflowAgentNodeExecution(input, loaded, session)
    usageRecorder = await session.modelCalls()
    totalNodes = workflow.nodes.length
    const configuredPlan = resolveWorkflowAgentStepPlan(input.host.definitions, {
      workflowId: workflow.id,
      step: node.agentStep,
    })
    modelId = configuredPlan.model.modelId
    const resolved = await session.authorizeActor(actorId, durableExecution.authorizationRef)
    const { requestedBy } = durableExecution
    const requester =
      requestedBy?.type === "user" ? await session.people.user(requestedBy.id) : null
    const executionContext = await createAgentExecutionContext({
      context,
      host: input.host,
      execution: durableExecution,
      actorId,
      runId: nodeRun.id,
      names: requester?.displayName ? { [`user:${requester.id}`]: requester.displayName } : {},
      authorization: { type: "principal", context: resolved.context },
      authorPrincipal: resolved.identity.principal,
    })
    // The step runs in this process: the worker pins its model and records each call.
    const model = await resolveLanguageModel(configuredPlan.model)
    const tokenRates = await readAgentContextTokenRates({
      tokenRates: context.storage.agents.tokenRates,
      projectId: context.id,
      model,
    })
    // Each call records itself, and what it measured of the model's tokenizer, as a run's does.
    const recorded = usageRecorder.wrapModel(model)
    const measured = measuringAgentContextTokenRates(recorded, {
      tokenRates: context.storage.agents.tokenRates,
      projectId: context.id,
      runId: nodeRun.id,
    })
    const prepared = prepareAgentModel({ ...configuredPlan, model: measured, tokenRates })
    const authorization = { type: "principal" as const, context: resolved.context }
    const propertyClearance = resolveAgentPropertyClearance(
      input.host.definitions.ontology,
      authorization
    )
    const plan = Object.freeze({
      ...configuredPlan,
      model: prepared.model,
      recordedModel: recorded,
      ontologyDocs: renderAgentRunOntologyDocs({
        sixb: executionContext.sixb,
        catalog: input.host.definitions.agent.ontologyDocs,
        ...(propertyClearance === undefined ? {} : { propertyClearance }),
      }),
      // On a branch, the step's prompt says its writebacks are simulated, as a run's does.
      ...(input.host.branch ? { branch: input.host.branch.name } : {}),
    })
    preparationComplete = true

    // Provisioning stops on `turnSignal` (cancellation, lost ownership or worker shutdown), never
    // because the node finished: a sandbox still booting then reaches the normal destroy once it
    // is ready.
    const nodeSignal = AbortSignal.any([turnSignal, ended.signal])
    environment = await createWorkflowAgentNodeEnvironment({
      openSandbox: workflowStepSandbox({
        context,
        session,
        run: reserved,
        ...(requestedBy === undefined ? {} : { requestedBy }),
        ...(node.agentStep.sandbox === undefined ? {} : { stepSandbox: node.agentStep.sandbox }),
      }),
      context: executionContext,
      plan,
      run: reserved,
      workflowId: workflow.id,
      stepId: node.agentStep.id,
      nodeInput: nodeRun.input,
      errorDetails: workflowAgentErrorDetails(nodeRun),
      callTool: workflowStepTools({
        host: input.host,
        context: executionContext,
        plan,
        logger: logs.logger.child({ actorId }),
        run: {
          kind: "workflow",
          id: nodeRun.id,
          workflowId: workflow.id,
          stepId: node.agentStep.id,
        },
        nodeInput: nodeRun.input,
      }),
      // Its searches bill to the step, as its other model calls do.
      webSearch: bindAgentWebSearch(input.host.definitions, {
        signal: nodeSignal,
        accounting: () => session.modelCalls(),
      }),
      signal: turnSignal,
      onDetachedTeardown: input.onDetachedTeardown,
    })
    bindAgentModelExecution(executionContext.sixb, {
      signal: nodeSignal,
      accounting: usageRecorder,
    })
    const result = await runWorkflowAgentNode({
      context: environment.turnContext,
      agentStepId: node.agentStep.id,
      plan,
      budget: prepared.budget,
      measuredBytesPerToken: prepared.measuredBytesPerToken,
      agentStep: node.agentStep,
      workflowId: workflow.id,
      workflowRunId: nodeRun.workflowRunId,
      nodeRunId: nodeRun.id,
      prompt: reserved.prompt,
      createdAt: reserved.createdAt,
      valueTypesById,
      signal: nodeSignal,
    })

    await environment.beforeFinalize()
    await session.finishSucceeded({
      modelId: result.modelId,
      finishReason: result.finishReason,
      trace: result.trace,
      output: result.output,
      totalNodes: workflow.nodes.length,
    })
  } catch (error) {
    // The worker's lease or the node's execution token was lost: whoever holds it now records the
    // fate.
    if (isLostExecution(error, signal)) return

    const debug =
      error instanceof WorkflowAgentNodeExecutionError
        ? {
            cause: error.cause,
            phase: error.phase,
            finishReason: error.finishReason,
            trace: error.trace,
          }
        : undefined

    // Output parsing and tool handling can fail after the final provider callback. Accounting
    // Accounting failure takes precedence so no later billable model call can start.
    let executionError = debug?.cause ?? error
    let failurePhase = debug?.phase
    try {
      usageRecorder?.assertHealthy()
    } catch (recordingError) {
      const sameAdmissionFailure =
        isAiUsageLimitFailure(executionError) && isAiUsageLimitFailure(recordingError)
      executionError = recordingError
      if (!sameAdmissionFailure) failurePhase = undefined
    }

    if (signal.aborted) throw executionError
    if (
      !preparationComplete &&
      !input.givenUp &&
      !input.lastAttempt &&
      !session.cancelled.aborted &&
      !isPermanentAgentPreparationError(executionError)
    ) {
      throw executionError
    }
    if (session.cancelled.aborted && (await session.wasCancelled())) {
      // The cancellation endpoint has already made the execution terminal, so it cannot be fenced
      // again. Still surface an accounting failure instead of silently acknowledging it.
      if (executionError instanceof ModelUsageRecordingError) throw executionError
      return
    }

    const status =
      session.cancelled.aborted && !(executionError instanceof ModelUsageRecordingError)
        ? "cancelled"
        : "failed"
    await environment?.beforeFinalize()
    const failed = await finishWorkflowAgentNodeFailed({
      session,
      nodeRun,
      agentStepId: nodeRun.nodeId,
      modelId,
      totalNodes,
      status,
      error: executionError,
      trace: debug?.trace,
      finishReason: debug?.finishReason,
      failurePhase,
    })
    if (status === "failed") {
      reportRunFailure(input.host, executionError, {
        projectId: context.id,
        attempt: reserved.attempt,
        runKind: "workflow",
        run: {
          runId: failed.run.id,
          workflowId: failed.run.workflowId,
        },
        failure: failed.failure,
      })
    }
  } finally {
    ended.abort()
    await logs.flush().catch(() => {})
    await session.close()
    await environment?.dispose()
  }
}

async function loadWorkflowAgentNodeExecution(
  input: ExecuteWorkflowAgentNodeInput
): Promise<WorkflowAgentNodeRecords | null> {
  const { context, node: executionRecord } = input
  const { nodeRunId } = executionRecord
  const runs = context.storage.workflowRuns
  if (!runs) {
    throw createSixbError(
      "internal.unexpected",
      "[SixbAgentWorker] Workflow agent nodes require workflow storage.",
      { details: { nodeRunId } }
    )
  }

  const nodeRun = await runs.nodes.getById({ projectId: context.id, id: nodeRunId })
  if (!nodeRun || nodeRun.nodeType !== "agent") {
    throw createSixbError(
      "internal.unexpected",
      `[SixbAgentWorker] Agent workflow node '${nodeRunId}' was not found.`,
      { details: { nodeRunId } }
    )
  }

  const workflowRun = await runs.getById({ projectId: context.id, id: nodeRun.workflowRunId })
  if (!workflowRun || workflowRun.status !== "waiting" || nodeRun.status !== "waiting") {
    const completedAt = new Date()
    const message = workflowRun
      ? `Parent workflow run is ${workflowRun.status}.`
      : "Parent workflow run is missing."
    await runs.agentNodes.cancel({
      projectId: context.id,
      nodeRunId: nodeRun.id,
      error: toSixbFailure(
        createSixbError("runtime.cancelled", message, {
          details: {
            agentStepId: nodeRun.nodeId,
            workflowId: nodeRun.workflowId,
            workflowRunId: nodeRun.workflowRunId,
            nodeRunId: nodeRun.id,
          },
        }),
        {
          allowedCodes: AGENT_RUN_FAILURE_CODES,
          at: completedAt,
        }
      ),
      completedAt,
    })
    return null
  }

  return { runs, executionRecord, nodeRun, workflowRun }
}

async function resolveWorkflowAgentNodeExecution(
  input: ExecuteWorkflowAgentNodeInput,
  loaded: WorkflowAgentNodeRecords,
  session: Pick<WorkflowAgentNodeSession, "execution">
): Promise<WorkflowAgentNodeExecutionContext> {
  const { host } = input
  const { runs, executionRecord, nodeRun, workflowRun } = loaded
  const durableExecution = await session.execution()
  if (!durableExecution) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbAgentWorker] Agent workflow node '${nodeRun.id}' references missing execution '${executionRecord.executionId}'.`,
      {
        details: {
          ...workflowAgentErrorDetails(nodeRun),
          executionId: executionRecord.executionId,
        },
      }
    )
  }
  if (
    durableExecution.source.type !== "execution" ||
    durableExecution.source.executionId !== workflowRun.executionId
  ) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbAgentWorker] Agent workflow node '${nodeRun.id}' execution is not linked to workflow run '${workflowRun.id}'.`,
      {
        details: {
          ...workflowAgentErrorDetails(nodeRun),
          executionId: executionRecord.executionId,
        },
      }
    )
  }

  const workflow = host.definitions.workflows.getById(nodeRun.workflowId)
  const node = workflow?.nodes[nodeRun.nodeIndex]
  if (!workflow || !node || node.type !== "agent" || node.id !== nodeRun.nodeId) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbAgentWorker] Workflow definition for agent node '${nodeRun.id}' is no longer available.`,
      { details: workflowAgentErrorDetails(nodeRun) }
    )
  }
  const actorId = workflowAgentStepActorId(workflow.id, node.agentStep.id)
  if (executionRecord.actorId !== actorId) {
    throw createSixbError(
      "internal.unexpected",
      `[SixbAgentWorker] Workflow agent step '${node.agentStep.id}' execution identity does not match its definition.`,
      { details: workflowAgentErrorDetails(nodeRun) }
    )
  }

  return {
    runs,
    executionRecord,
    nodeRun,
    workflowRun,
    workflow,
    node,
    actorId,
    durableExecution,
    valueTypesById: host.definitions.ontology.getValueTypesById(),
  }
}

async function finishWorkflowAgentNodeFailed(input: {
  readonly session: WorkflowAgentNodeSession
  readonly nodeRun: WorkflowNodeRunRecord
  readonly agentStepId: string
  readonly modelId?: string
  /** The workflow's node count; absent when its definition is gone. */
  readonly totalNodes?: number
  readonly status: "failed" | "cancelled"
  readonly error: unknown
  readonly finishReason?: AgentRunFinishReason
  readonly trace?: readonly AgentMessagePart[]
  readonly failurePhase?: WorkflowAgentFailurePhase
}): Promise<{
  readonly node: WorkflowNodeRunRecord
  readonly run: WorkflowRunRecord
  readonly failure: SixbFailure<WorkflowRunFailureCode>
}> {
  const at = new Date()
  const agentErrorDetails = {
    ...workflowAgentErrorDetails(input.nodeRun),
    ...(input.failurePhase === undefined ? {} : { failurePhase: input.failurePhase }),
  }
  const agentExecutionError =
    input.failurePhase === undefined
      ? input.error
      : attachWorkflowAgentFailureDetails(input.error, input.status, agentErrorDetails)
  const workflowFailureError =
    input.status === "failed"
      ? isAiUsageLimitFailure(agentExecutionError)
        ? agentExecutionError
        : createWorkflowNodeFailure(input.error, {
            workflowId: input.nodeRun.workflowId,
            workflowRunId: input.nodeRun.workflowRunId,
            nodeId: input.nodeRun.nodeId,
            nodeRunId: input.nodeRun.id,
            failurePhase: input.failurePhase,
            modelId: input.modelId,
            child: { type: "agent", agentStepId: input.agentStepId },
          })
      : createSixbError(
          "runtime.cancelled",
          summarizeErrorMessage(input.error, "Agent workflow node execution failed."),
          {
            cause: input.error,
            details: agentErrorDetails,
          }
        )
  const workflowFailure = toSixbFailure(workflowFailureError, {
    allowedCodes: WORKFLOW_RUN_FAILURE_CODES,
    at,
  })
  const finished = await input.session.finishFailed({
    status: input.status,
    at,
    ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
    ...(input.finishReason === undefined ? {} : { finishReason: input.finishReason }),
    ...(input.trace === undefined ? {} : { trace: input.trace }),
    agentError: toAgentExecutionFailure(agentExecutionError, {
      status: input.status,
      at,
      details: agentErrorDetails,
    }),
    workflowError: workflowFailure,
    ...(input.totalNodes === undefined ? {} : { totalNodes: input.totalNodes }),
  })
  return { ...finished, failure: workflowFailure }
}

function attachWorkflowAgentFailureDetails(
  error: unknown,
  status: "failed" | "cancelled",
  details: Readonly<Record<string, string>>
): unknown {
  if (status === "cancelled") {
    return createSixbError(
      "runtime.cancelled",
      summarizeErrorMessage(error, "Agent workflow node execution was cancelled."),
      { cause: error, details }
    )
  }
  if (
    isSixbError(error) &&
    (error.code === "internal.unexpected" ||
      error.code === "agent.execution_failed" ||
      error.code === "ai.usage_limit_exceeded" ||
      error.code === "ai.usage_limit_unavailable")
  ) {
    const errorDetails =
      (error.code === "ai.usage_limit_exceeded" || error.code === "ai.usage_limit_unavailable") &&
      typeof error.details === "object" &&
      error.details !== null &&
      !Array.isArray(error.details)
        ? { ...(error.details as ReadonlyJsonObject), ...details }
        : details
    return createSixbError(error.code, error.message, { cause: error, details: errorDetails })
  }
  return error
}

function isAiUsageLimitFailure(error: unknown): error is ReturnType<typeof createSixbError> {
  return (
    isSixbError(error) &&
    (error.code === "ai.usage_limit_exceeded" || error.code === "ai.usage_limit_unavailable")
  )
}

interface WorkflowAgentErrorDetails extends Readonly<Record<string, string>> {
  readonly agentStepId: string
  readonly workflowId: string
  readonly workflowRunId: string
  readonly nodeId: string
  readonly nodeRunId: string
}

function workflowAgentErrorDetails(
  nodeRun: Pick<WorkflowNodeRunRecord, "id" | "workflowId" | "workflowRunId" | "nodeId">
): WorkflowAgentErrorDetails {
  return {
    agentStepId: nodeRun.nodeId,
    workflowId: nodeRun.workflowId,
    workflowRunId: nodeRun.workflowRunId,
    nodeId: nodeRun.nodeId,
    nodeRunId: nodeRun.id,
  }
}

/**
 * How a workflow step calls a project tool: in this process, as the step, with its execution's
 * SDK, its input's files as attachments and its logger. Only a tool the step selects runs.
 */
export function workflowStepTools(input: {
  readonly host: AgentWorkerHost
  readonly context: AgentRunnerContext
  readonly plan: Pick<ResolvedAgentExecutionPlan, "tools">
  readonly logger: Logger
  readonly run: AgentToolRunInfo
  readonly nodeInput: WorkflowIOSnapshot
}): AgentToolCaller {
  const selected = new Set(input.plan.tools.map((tool) => tool.name))
  const attachments = workflowInputToolAttachments({
    input: input.nodeInput,
    blobStorage: input.context.blobStorage,
  })
  return (call, { signal, maxFileBytes, contextDirectory }) => {
    const definition = selected.has(call.toolName)
      ? input.host.definitions.tools.getByName(call.toolName)
      : null
    if (!definition) {
      throw new AgentToolPublicError(`[SixbAgentWorker] Tool '${call.toolName}' is not available.`)
    }
    return runAgentTool({
      definition,
      valueTypesById: input.host.definitions.ontology.getValueTypesById(),
      call,
      signal,
      run: input.run,
      sixb: input.context.sixb,
      logger: input.logger,
      attachments,
      files: input.context.blobStorage,
      ...(maxFileBytes === undefined ? {} : { maxFileBytes }),
      ...(contextDirectory === undefined ? {} : { contextDirectory }),
    })
  }
}
