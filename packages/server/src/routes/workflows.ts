import {
  type Principal,
  type SixbHostView,
  SYSTEM_PRINCIPAL,
  type WorkflowAgentNodeRunView,
  type WorkflowDefinition,
  type WorkflowNodeRunView,
  WorkflowRunRetryError,
} from "@sixb/core"
import { publishAgentRunCancel } from "@sixb/core/internal/agents"
import { reportRunFailure } from "@sixb/core/internal/error-reporting"
import { captureSixbFailure, createSixbError, toSixbFailure } from "@sixb/core/internal/errors"
import { assertValidFileRefs } from "@sixb/core/internal/ontology"
import type { WorkflowRunView } from "@sixb/core/internal/request-execution"
import { isKnownWaitReason } from "@sixb/core/internal/storage"
import {
  cancelWorkflowRunWithWaits,
  enqueueWorkflowResume,
  failWaitingWorkflowRun,
  hashWorkflowShape,
  planWorkflowRunRetry,
  ranOnNewerRelease,
  readWorkflowRunRetryState,
  snapshotWorkflowInterventionResponse,
  startedNodesChange,
  type WorkflowInterventionNodeDefinition,
  type WorkflowNodeDefinition,
  wakeAfterWorkflowRunEnded,
  workflowConditionShape,
  workflowDefinitionChanged,
  workflowShape,
} from "@sixb/core/internal/workflows"
import type {
  WorkflowInterventionRecord,
  WorkflowNodeRunRecord,
  WorkflowRunRecord,
  WorkflowRunStorage,
  WorkflowShape,
} from "@sixb/core/storage"
import { AGENT_RUN_FAILURE_CODES, WORKFLOW_RUN_FAILURE_CODES } from "@sixb/core/storage"
import type { Elysia } from "elysia"
import { z } from "zod"
import { accessTokenSecurityRequirement } from "../auth/access-token-boundary"
import { requestActor, requestAuthState, requireRequestSixb } from "../auth/scope"
import {
  createContextualFileContentResponse,
  fileContentGetResponses,
  fileContentHeadResponses,
  handleFileContentQueryValidationError,
} from "../files/content"
import { SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT } from "../openapi/security"
import { OPENAPI_TAGS } from "../openapi/tags"
import { codedErrorResponseSchema, ErrorResponseSchema } from "../schemas/common"
import { FileContentQuerySchema } from "../schemas/files"
import {
  CancelWorkflowInterventionBodySchema,
  CancelWorkflowInterventionResponseSchema,
  CancelWorkflowRunBodySchema,
  CancelWorkflowRunResponseSchema,
  RequestWorkflowRunBodySchema,
  RequestWorkflowRunResponseSchema,
  RetryWorkflowRunBodySchema,
  RetryWorkflowRunRefusedSchema,
  RetryWorkflowRunResponseSchema,
  SubmitWorkflowInterventionBodySchema,
  SubmitWorkflowInterventionResponseSchema,
  WorkflowAgentNodeExecutionSchema,
  WorkflowInterventionListResponseSchema,
  WorkflowInterventionParamsSchema,
  WorkflowInterventionSchema,
  WorkflowInterventionsQuerySchema,
  WorkflowParamsSchema,
  WorkflowRunDetailResponseSchema,
  WorkflowRunListResponseSchema,
  WorkflowRunParamsSchema,
  WorkflowRunsQuerySchema,
  WorkflowSchema,
} from "../schemas/workflows"
import {
  handleRouteError,
  parseDate,
  parseOptionalInt,
  toIsoString,
  unconfiguredStorageResponse,
} from "../utils/http"

const WorkflowRunFileContentQuerySchema = FileContentQuerySchema.extend({
  path: z
    .string()
    .min(1)
    .regex(
      /^\/(?:input|output)(?:\/|$)/,
      "Workflow run file content paths must start with /input/ or /output/"
    ),
})

const WorkflowNodeFileContentQuerySchema = FileContentQuerySchema.extend({
  path: z
    .string()
    .min(1)
    .regex(
      /^\/(?:input|output)(?:\/|$)/,
      "Workflow node file content paths must start with /input/ or /output/"
    ),
})

const WorkflowNodeFileContentParamsSchema = WorkflowRunParamsSchema.extend({
  nodeKey: z.string().min(1),
})

function serializeWorkflowRunSummary(run: WorkflowRunView) {
  return {
    id: run.id,
    projectId: run.projectId,
    workflowId: run.workflowId,
    status: run.status,
    queuedAt: run.queuedAt ? toIsoString(run.queuedAt) : undefined,
    startedAt: toIsoString(run.startedAt),
    finishedAt: run.finishedAt ? toIsoString(run.finishedAt) : undefined,
    error: run.error,
    requestedBy: serializePrincipal(run.requestedBy ?? SYSTEM_PRINCIPAL),
    ...runSubject(run.input),
    ...(run.parentRunId === undefined ? {} : { parentRunId: run.parentRunId }),
    ...(run.status === "waiting" && run.wait && isKnownWaitReason(run.wait.reason)
      ? {
          wait: {
            reason: run.wait.reason,
            nodeRunId: run.wait.nodeRunId,
            ...(run.wait.wakeAt ? { wakeAt: toIsoString(run.wait.wakeAt) } : {}),
          },
        }
      : {}),
  }
}

function serializeWorkflowRunDetail(run: WorkflowRunView) {
  return {
    ...serializeWorkflowRunSummary(run),
    input: run.input,
    output: run.output,
  }
}

type SerializedWorkflowRun = ReturnType<typeof serializeWorkflowRunSummary>

/**
 * The object a run is about, from its input: the first object reference among its fields, such as
 * the ticket a triage run triages. What the Console names a run by, beside its workflow.
 */
function runSubject(input: WorkflowRunView["input"]) {
  for (const value of Object.values(input)) {
    if (!isRecord(value)) continue

    const { objectTypeId, primaryId } = value
    if (typeof objectTypeId === "string" && typeof primaryId === "string") {
      return { subject: { objectTypeId, primaryId } }
    }
  }

  return {}
}

/**
 * A queued run held by its workflow's concurrency limit, with how many runs of its key it waits
 * behind: those in progress and those requested before it. A queued run with room to start is
 * only waiting for a worker, and says nothing.
 */
async function waitingBehind(
  host: SixbHostView,
  storage: Pick<WorkflowRunStorage, "countAhead">,
  run: WorkflowRunView
): Promise<{ readonly waitingBehind?: number }> {
  const limit = host.definitions.workflows.getById(run.workflowId)?.concurrency?.limit
  if (run.status !== "queued" || run.concurrencyKey === undefined || limit === undefined) {
    return {}
  }

  const ahead = await storage.countAhead({ projectId: run.projectId, id: run.id })
  return ahead >= limit ? { waitingBehind: ahead } : {}
}

/** For a failed run: where a retry restarts it, or why it can't, from what storage holds now. */
async function retryPlan(
  host: SixbHostView,
  storage: WorkflowRunStorage,
  run: WorkflowRunView
): Promise<{ readonly retry?: ReturnType<typeof planWorkflowRunRetry> }> {
  if (run.status !== "failed") return {}

  const workflow = host.definitions.workflows.getById(run.workflowId)
  const state = await readWorkflowRunRetryState(storage, run, workflow)
  return { retry: planWorkflowRunRetry(state) }
}

/** A node's run, with how its children stand for a node that starts them. */
async function serializeWorkflowNodeRunWithChildren(
  storage: Pick<WorkflowRunStorage, "children">,
  node: WorkflowNodeRunView
) {
  if (node.nodeType !== "workflow" && node.nodeType !== "forEach") {
    return serializeWorkflowNodeRun(node)
  }

  const children = await storage.children.count({
    projectId: node.projectId,
    parentNodeRunId: node.id,
  })
  return { ...serializeWorkflowNodeRun(node), children }
}

function serializeWorkflowNodeRun(node: WorkflowNodeRunView) {
  return {
    id: node.id,
    projectId: node.projectId,
    workflowRunId: node.workflowRunId,
    workflowId: node.workflowId,
    nodeIndex: node.nodeIndex,
    nodeType: node.nodeType,
    nodeId: node.nodeId,
    nodeKey: node.nodeKey,
    status: node.status,
    input: node.input,
    startedAt: toIsoString(node.startedAt),
    finishedAt: node.finishedAt ? toIsoString(node.finishedAt) : undefined,
    output: node.output,
    error: node.error,
    attempt: node.attempt,
    ...(node.earlierErrors ? { earlierErrors: node.earlierErrors } : {}),
    ...(node.restartAttempt === undefined ? {} : { restartAttempt: node.restartAttempt }),
    ...(node.agentExecution
      ? { agentExecution: serializeWorkflowAgentExecutionSummary(node.agentExecution) }
      : {}),
  }
}

function serializePrincipal(principal: Principal): Principal {
  return { type: principal.type, id: principal.id }
}

function serializeWorkflowAgentExecutionSummary(execution: WorkflowAgentNodeRunView) {
  return {
    status: execution.status,
    attempt: execution.attempt,
    modelId: execution.modelId,
    finishReason: execution.finishReason,
    usage: execution.usage,
    cost: execution.cost,
    startedAt: execution.startedAt ? toIsoString(execution.startedAt) : undefined,
    completedAt: execution.completedAt ? toIsoString(execution.completedAt) : undefined,
  }
}

function serializeWorkflowAgentExecution(execution: WorkflowAgentNodeRunView) {
  return {
    ...serializeWorkflowAgentExecutionSummary(execution),
    nodeRunId: execution.nodeRunId,
    prompt: execution.prompt,
    trace: execution.trace,
    diagnostics: execution.diagnostics,
    failurePhase: workflowAgentFailurePhase(execution),
    error: execution.error,
    createdAt: toIsoString(execution.createdAt),
  }
}

function workflowAgentFailurePhase(
  execution: WorkflowAgentNodeRunView
): "agent-loop" | "structured-finalizer" | undefined {
  const details = execution.error?.details
  if (!isRecord(details)) return undefined

  const phase = details.failurePhase
  return phase === "agent-loop" || phase === "structured-finalizer" ? phase : undefined
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function toWorkflowCancellationFailure(input: {
  readonly message: string
  readonly at: Date
  readonly workflowId: string
  readonly runId: string
  readonly nodeRunId?: string
}) {
  const details: Readonly<Record<string, string>> = input.nodeRunId
    ? {
        workflowId: input.workflowId,
        workflowRunId: input.runId,
        nodeRunId: input.nodeRunId,
      }
    : { workflowId: input.workflowId, workflowRunId: input.runId }
  return toSixbFailure(createSixbError("runtime.cancelled", input.message, { details }), {
    allowedCodes: WORKFLOW_RUN_FAILURE_CODES,
    at: input.at,
  })
}

function toAgentCancellationFailure(input: {
  readonly message: string
  readonly at: Date
  readonly agentStepId: string
  readonly workflowId: string
  readonly runId: string
  readonly nodeRunId: string
}) {
  return toSixbFailure(
    createSixbError("runtime.cancelled", input.message, {
      details: {
        agentStepId: input.agentStepId,
        workflowId: input.workflowId,
        workflowRunId: input.runId,
        nodeRunId: input.nodeRunId,
      },
    }),
    {
      allowedCodes: AGENT_RUN_FAILURE_CODES,
      at: input.at,
    }
  )
}
function serializeWorkflowIntervention(intervention: WorkflowInterventionRecord) {
  return {
    id: intervention.id,
    projectId: intervention.projectId,
    workflowId: intervention.workflowId,
    workflowRunId: intervention.workflowRunId,
    nodeRunId: intervention.nodeRunId,
    nodeIndex: intervention.nodeIndex,
    nodeId: intervention.nodeId,
    nodeKey: intervention.nodeKey,
    interventionId: intervention.interventionId,
    input: intervention.input,
    defaultResponse: intervention.defaultResponse,
    status: intervention.status,
    requestedAt: toIsoString(intervention.requestedAt),
    expiresAt: intervention.expiresAt ? toIsoString(intervention.expiresAt) : undefined,
    submittedAt: intervention.submittedAt ? toIsoString(intervention.submittedAt) : undefined,
    submittedBy: intervention.submittedBy,
    response: intervention.response,
    cancelledAt: intervention.cancelledAt ? toIsoString(intervention.cancelledAt) : undefined,
    cancelledBy: intervention.cancelledBy,
    expiredAt: intervention.expiredAt ? toIsoString(intervention.expiredAt) : undefined,
  }
}

async function workflowRunFileContentResponse(
  host: SixbHostView,
  context: {
    readonly params: { readonly runId: string }
    readonly query: unknown
    readonly request: Request
    readonly set: { status?: number | string }
  },
  options: { readonly head?: boolean } = {}
) {
  const sixb = requireRequestSixb(context)

  const storage = host.storage.workflowRuns
  if (!storage) {
    return unconfiguredStorageResponse(context.set, "Workflow run storage")
  }

  return createContextualFileContentResponse({
    blobStorage: host.blobStorage,
    query: context.query,
    querySchema: WorkflowRunFileContentQuerySchema,
    request: context.request,
    set: context.set,
    head: options.head,
    resolveRoot: async () => {
      const run = await sixb.workflows.runs.getById(context.params.runId)
      return run ? serializeWorkflowRunDetail(run) : null
    },
  })
}

async function workflowNodeFileContentResponse(
  host: SixbHostView,
  context: {
    readonly params: { readonly runId: string; readonly nodeKey: string }
    readonly query: unknown
    readonly request: Request
    readonly set: { status?: number | string }
  },
  options: { readonly head?: boolean } = {}
) {
  const sixb = requireRequestSixb(context)

  const storage = host.storage.workflowRuns
  if (!storage) {
    return unconfiguredStorageResponse(context.set, "Workflow run storage")
  }

  return createContextualFileContentResponse({
    blobStorage: host.blobStorage,
    query: context.query,
    querySchema: WorkflowNodeFileContentQuerySchema,
    request: context.request,
    set: context.set,
    head: options.head,
    resolveRoot: async () => {
      const run = await sixb.workflows.runs.getById(context.params.runId)
      if (!run) {
        return null
      }

      const result = await sixb.workflows.runs.listNodes(run.id, {
        nodeKey: context.params.nodeKey,
        limit: 1,
        order: "asc",
      })
      const [node] = result?.nodes ?? []
      if (!node) {
        return null
      }

      return serializeWorkflowNodeRun(node)
    },
  })
}

async function getLatestWorkflowRun(
  sixb: ReturnType<typeof requireRequestSixb>,
  workflowId: string
): Promise<SerializedWorkflowRun | null> {
  const result = await sixb.workflows.runs.listLatest([workflowId])

  const [latest] = result.runs
  return latest ? serializeWorkflowRunSummary(latest) : null
}

async function getLatestWorkflowRuns(
  sixb: ReturnType<typeof requireRequestSixb>,
  workflowIds: readonly string[]
): Promise<Map<string, SerializedWorkflowRun>> {
  if (workflowIds.length === 0) {
    return new Map()
  }

  const result = await sixb.workflows.runs.listLatest(workflowIds)

  return new Map(result.runs.map((run) => [run.workflowId, serializeWorkflowRunSummary(run)]))
}

function serializeWorkflow(
  workflow: WorkflowDefinition,
  latestRun: SerializedWorkflowRun | null,
  folder: string | undefined
): ReturnType<typeof WorkflowSchema.parse> {
  return WorkflowSchema.parse({
    id: workflow.id,
    folder,
    input: workflow.input,
    ...(workflow.output === undefined ? {} : { output: workflow.output }),
    triggers: workflow.triggers,
    nodes: workflow.nodes.map((node) => ({
      ...serializeWorkflowNode(node),
      ...conditionField(node),
    })),
    flow: serializeWorkflowFlow(workflowShape(workflow)),
    latestRun,
  })
}

/**
 * What the Console draws of a shape: each node's kind, condition and policy, and concurrency.
 * Read from the shapes runs stored, which a release before or after this one may have written:
 * every field is read defensively, and a kind this version doesn't know passes through as it is.
 */
function serializeWorkflowFlow(shape: WorkflowShape) {
  return {
    nodes: shape.nodes.map((stored) => {
      const node = stored as Partial<Record<string, unknown>> & WorkflowShape["nodes"][number]
      const retry = node.retry as { attempts?: unknown } | undefined
      const child = node.workflow as { id?: unknown } | undefined
      const action = node.action as { id?: unknown } | undefined

      return {
        type: String(node.type),
        id: String(node.id),
        key: String(node.key),
        ...(node.condition === undefined ? {} : { condition: node.condition }),
        ...positiveInteger("attempts", retry?.attempts),
        ...positiveInteger("timeoutMs", node.timeoutMs),
        ...(typeof child?.id === "string" ? { workflowId: child.id } : {}),
        ...(node.type === "forEach" ? positiveInteger("concurrency", node.concurrency) : {}),
        ...(typeof node.allowFailures === "boolean" ? { allowFailures: node.allowFailures } : {}),
        ...(node.type === "sleep" ? positiveInteger("durationMs", node.durationMs) : {}),
        ...(typeof action?.id === "string" ? { actionId: action.id } : {}),
      }
    }),
    ...(shape.concurrency === undefined ? {} : { concurrency: shape.concurrency }),
  }
}

function positiveInteger(name: string, value: unknown): Record<string, number> {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? { [name]: value }
    : {}
}

/**
 * The flow a run ran: the shape it last recorded, which the workflow may have changed since. A run
 * that recorded none, queued or from before shapes were recorded, gets the workflow's as it is
 * now, `recorded: false`: its node runs pair with it only where id, kind and key match. A run of a
 * removed workflow keeps its own, or has no flow.
 */
async function runFlow(host: SixbHostView, storage: WorkflowRunStorage, run: WorkflowRunView) {
  const workflow = host.definitions.workflows.getById(run.workflowId)
  const current = workflow ? workflowShape(workflow) : null

  const recorded = run.definitionHash
    ? await storage.definitions.get({ projectId: run.projectId, hash: run.definitionHash })
    : null
  const shape = recorded?.shape ?? current
  if (!shape) return {}

  const changed =
    recorded !== null && current !== null && hashWorkflowShape(current) !== recorded.hash

  return {
    flow: {
      ...serializeWorkflowFlow(shape),
      changed,
      removed: workflow === null,
      recorded: recorded !== null,
    },
  }
}

/** A node's condition, as the workflow's shape records it. */
function conditionField(node: WorkflowNodeDefinition) {
  const condition = workflowConditionShape(node)
  return condition === undefined ? {} : { condition }
}

function serializeWorkflowNode(node: WorkflowNodeDefinition) {
  if (node.type === "step") {
    return {
      type: "step" as const,
      id: node.id,
      key: node.key,
      input: node.step.input,
      output: node.step.output,
    }
  }

  if (node.type === "action") {
    return {
      type: "action" as const,
      id: node.id,
      key: node.key,
      ...(node.action.binding.kind === "object"
        ? { objectTypeId: node.action.binding.objectType.id }
        : {}),
      params: node.action.params,
    }
  }

  if (node.type === "agent") {
    return {
      type: "agent" as const,
      id: node.id,
      key: node.key,
      input: node.agentStep.input,
      output: node.agentStep.output,
    }
  }

  if (node.type === "sleep") {
    return {
      type: "sleep" as const,
      id: node.id,
      key: node.key,
      ...(node.durationMs === undefined ? {} : { durationMs: node.durationMs }),
    }
  }

  if (node.type === "end") {
    return { type: "end" as const, id: node.id, key: node.key }
  }

  if (node.type === "workflow") {
    return { type: "workflow" as const, id: node.id, key: node.key, workflowId: node.workflow.id }
  }

  if (node.type === "forEach") {
    return {
      type: "forEach" as const,
      id: node.id,
      key: node.key,
      workflowId: node.workflow.id,
      concurrency: node.concurrency,
      results: node.results,
      allowFailures: node.allowFailures,
    }
  }

  return {
    type: "intervention" as const,
    id: node.id,
    key: node.key,
    input: node.intervention.input,
    response: node.intervention.response,
    description: node.intervention.description,
  }
}

/**
 * The review's node as the workflow declares it now, once every node its run started still matches
 * it: the check the run's resume makes. A review whose run a deploy moved can never be answered, so
 * it doesn't wait for one: the run ends `failed` with `workflow.definition_changed`, as its resume
 * would end it, and the answer is refused. A run a newer release still rolling out ran last is that
 * release's to judge, as a worker leaves it: the answer is refused for now, and nothing changes.
 */
async function requireUnchangedInterventionNode(
  host: SixbHostView,
  workflow: WorkflowDefinition,
  intervention: WorkflowInterventionRecord
): Promise<WorkflowInterventionNodeDefinition> {
  const runs = host.storage.workflowRuns
  if (!runs) throw new Error("[SixbServer] Workflow run storage is not configured.")

  const [run, started] = await Promise.all([
    runs.getById({ projectId: host.id, id: intervention.workflowRunId }),
    runs.nodes.list({
      projectId: host.id,
      workflowRunId: intervention.workflowRunId,
      order: "asc",
    }),
  ])
  const change = run ? startedNodesChange({ workflow, nodeRuns: started.nodes }) : null

  if (run && change) {
    const definitionHash = hashWorkflowShape(workflowShape(workflow))
    if (await ranOnNewerRelease({ workflowRuns: runs, projectId: host.id, run, definitionHash })) {
      throw new NewerReleaseRunError(run)
    }

    await failRunOnDefinitionChange(host, runs, workflow, run, intervention, change)

    throw createSixbError(
      "workflow.definition_changed",
      `[SixbServer] Workflow '${workflow.id}' changed since this review opened: ${change.reason} Workflow run '${run.id}' ended failed; request the workflow again to start over on the new version.`,
      { details: { workflowId: workflow.id, workflowRunId: run.id, nodeId: change.nodeRun.nodeId } }
    )
  }

  const node = workflow.nodes[intervention.nodeIndex]
  if (node?.type !== "intervention" || node.intervention.id !== intervention.interventionId) {
    throw new Error(
      `[SixbServer] Workflow intervention '${intervention.id}' does not match a registered intervention node.`
    )
  }

  return node
}

/** An answer for a run a newer release ran last, refused until that release has rolled out. */
class NewerReleaseRunError extends Error {
  readonly name = "NewerReleaseRunError"

  constructor(run: WorkflowRunRecord) {
    super(
      `[SixbServer] Workflow run '${run.id}' last ran on a newer version of workflow '${run.workflowId}' than this server's, which is still rolling out. Answer the review again once the deploy is done.`
    )
  }
}

/**
 * Ends the run as a resume that met the change would: its review cancelled, its node and the run
 * `failed`, through the run's own fence, then what its end lets go on woken (the next run of its
 * key, its parent), and the end reported and announced. A run something else moved
 * on meanwhile is left as it is.
 */
async function failRunOnDefinitionChange(
  host: SixbHostView,
  runs: WorkflowRunStorage,
  workflow: WorkflowDefinition,
  run: WorkflowRunRecord,
  intervention: WorkflowInterventionRecord,
  change: { readonly nodeRun: WorkflowNodeRunRecord; readonly reason: string }
): Promise<void> {
  const error = workflowDefinitionChanged({
    workflowId: workflow.id,
    workflowRunId: run.id,
    ...change,
  })

  const failed = await failWaitingWorkflowRun(host.storage, {
    projectId: host.id,
    runId: run.id,
    nodeRunId: intervention.nodeRunId,
    error,
    failure: (waiting) =>
      captureSixbFailure(error, {
        allowedCodes: WORKFLOW_RUN_FAILURE_CODES,
        defaultCode: "internal.unexpected",
        details: { workflowId: waiting.workflowId, runId: waiting.id },
      }),
  })
  if (!failed) {
    throw new Error(
      `[SixbServer] Workflow run '${run.id}' no longer waits for this review; it has moved on.`
    )
  }

  await wakeAfterWorkflowRunEnded(host.queues.workflows, runs, failed.run)

  reportRunFailure(host, error, {
    projectId: host.id,
    attempt: failed.run.attempt,
    runKind: "workflow",
    run: { runId: failed.run.id, workflowId: failed.run.workflowId },
    failure: failed.failure,
  })

  const node = failed.node
  await host.events.emit(
    {
      events: [
        ...(node?.finishedAt
          ? [
              {
                type: "workflow.run.node.finished" as const,
                payload: {
                  workflowId: node.workflowId,
                  runId: node.workflowRunId,
                  nodeRunId: node.id,
                  nodeIndex: node.nodeIndex,
                  totalNodes: workflow.nodes.length,
                  nodeType: node.nodeType,
                  nodeId: node.nodeId,
                  nodeKey: node.nodeKey,
                  status: "failed" as const,
                  finishedAt: node.finishedAt.toISOString(),
                  ...(node.error ? { error: node.error } : {}),
                },
              },
            ]
          : []),
        {
          type: "workflow.run.finished",
          payload: {
            workflowId: failed.run.workflowId,
            runId: failed.run.id,
            status: "failed",
            finishedAt: (failed.run.finishedAt ?? new Date()).toISOString(),
            error: failed.failure,
          },
        },
      ],
    },
    { source: "SixbServer" }
  )
}

function assertPendingIntervention(intervention: WorkflowInterventionRecord): void {
  if (intervention.status !== "pending") {
    throw new Error(`[SixbServer] Workflow intervention '${intervention.id}' is not pending.`)
  }
}

async function emitWorkflowInterventionSubmitted(
  host: SixbHostView,
  intervention: WorkflowInterventionRecord
): Promise<void> {
  if (!intervention.submittedAt) {
    throw new Error(`[SixbServer] Submitted intervention '${intervention.id}' has no submittedAt.`)
  }

  await host.events.append({
    events: [
      {
        type: "workflow.intervention.submitted",
        payload: {
          workflowId: intervention.workflowId,
          runId: intervention.workflowRunId,
          nodeRunId: intervention.nodeRunId,
          interventionId: intervention.interventionId,
          pendingInterventionId: intervention.id,
          submittedAt: intervention.submittedAt.toISOString(),
        },
      },
    ],
  })
}

async function emitWorkflowInterventionCancelled(input: {
  readonly host: SixbHostView
  readonly workflow: WorkflowDefinition | null
  readonly intervention: WorkflowInterventionRecord
  readonly node: WorkflowNodeRunRecord
  readonly run: WorkflowRunRecord
}): Promise<void> {
  const { host, workflow, intervention, node, run } = input
  if (!intervention.cancelledAt) {
    throw new Error(`[SixbServer] Cancelled intervention '${intervention.id}' has no cancelledAt.`)
  }
  if (!node.finishedAt) {
    throw new Error(`[SixbServer] Cancelled workflow node run '${node.id}' has no finishedAt.`)
  }
  if (!run.finishedAt) {
    throw new Error(`[SixbServer] Cancelled workflow run '${run.id}' has no finishedAt.`)
  }

  const totalNodes = await countWorkflowNodes(host, workflow, run, [node])
  await host.events.append({
    events: [
      {
        type: "workflow.intervention.cancelled",
        payload: {
          workflowId: intervention.workflowId,
          runId: intervention.workflowRunId,
          nodeRunId: intervention.nodeRunId,
          interventionId: intervention.interventionId,
          pendingInterventionId: intervention.id,
          cancelledAt: intervention.cancelledAt.toISOString(),
        },
      },
      {
        type: "workflow.run.node.finished",
        payload: {
          workflowId: node.workflowId,
          runId: node.workflowRunId,
          nodeRunId: node.id,
          nodeIndex: node.nodeIndex,
          totalNodes,
          nodeType: node.nodeType,
          nodeId: node.nodeId,
          nodeKey: node.nodeKey,
          status: "cancelled",
          finishedAt: node.finishedAt.toISOString(),
          ...(node.error ? { error: node.error } : {}),
        },
      },
      {
        type: "workflow.run.finished",
        payload: {
          workflowId: run.workflowId,
          runId: run.id,
          status: "cancelled",
          finishedAt: run.finishedAt.toISOString(),
          ...(run.error ? { error: run.error } : {}),
          ...(run.parentRunId === undefined ? {} : { parentRunId: run.parentRunId }),
        },
      },
    ],
  })
}

async function emitWorkflowRunCancelled(input: {
  readonly host: SixbHostView
  readonly workflow: WorkflowDefinition | null
  readonly run: WorkflowRunRecord
  readonly nodes: readonly WorkflowNodeRunRecord[]
}): Promise<void> {
  const { host, workflow, run, nodes } = input
  if (!run.finishedAt) {
    throw new Error(`[SixbServer] Cancelled workflow run '${run.id}' has no finishedAt.`)
  }

  const totalNodes = nodes.length > 0 ? await countWorkflowNodes(host, workflow, run, nodes) : 0
  await host.events.append({
    events: [
      ...nodes.flatMap((node) =>
        node.finishedAt
          ? [
              {
                type: "workflow.run.node.finished" as const,
                payload: {
                  workflowId: node.workflowId,
                  runId: node.workflowRunId,
                  nodeRunId: node.id,
                  nodeIndex: node.nodeIndex,
                  totalNodes,
                  nodeType: node.nodeType,
                  nodeId: node.nodeId,
                  nodeKey: node.nodeKey,
                  status: "cancelled" as const,
                  finishedAt: node.finishedAt.toISOString(),
                  ...(node.error ? { error: node.error } : {}),
                },
              },
            ]
          : []
      ),
      {
        type: "workflow.run.finished",
        payload: {
          workflowId: run.workflowId,
          runId: run.id,
          status: "cancelled",
          finishedAt: run.finishedAt.toISOString(),
          ...(run.error ? { error: run.error } : {}),
          ...(run.parentRunId === undefined ? {} : { parentRunId: run.parentRunId }),
        },
      },
    ],
  })
}

/**
 * A run of a workflow a deploy removed can still be cancelled: its node count comes from the shape it
 * last ran on, or, for a run that never recorded one, from how far it got.
 */
async function countWorkflowNodes(
  host: SixbHostView,
  workflow: WorkflowDefinition | null,
  run: WorkflowRunRecord,
  nodes: readonly WorkflowNodeRunRecord[]
): Promise<number> {
  if (workflow) return workflow.nodes.length

  const stored = run.definitionHash
    ? await host.storage.workflowRuns?.definitions.get({
        projectId: host.id,
        hash: run.definitionHash,
      })
    : null

  return stored?.shape.nodes.length ?? Math.max(...nodes.map((node) => node.nodeIndex)) + 1
}

export function registerWorkflowRoutes(app: Elysia, host: SixbHostView) {
  return app
    .get(
      "/api/workflows",
      async (context) => {
        const sixb = requireRequestSixb(context)
        const workflows = sixb.workflows.list()
        const latestRuns = await getLatestWorkflowRuns(
          sixb,
          workflows.map((workflow) => workflow.id)
        )

        return workflows.map((workflow) =>
          serializeWorkflow(
            workflow,
            latestRuns.get(workflow.id) ?? null,
            host.definitions.folders.workflows?.get(workflow.id)
          )
        )
      },
      {
        response: { 200: WorkflowSchema.array() },
        detail: {
          summary: "List registered workflows",
          tags: [OPENAPI_TAGS.workflows.name],
          operationId: "listWorkflows",
          security: accessTokenSecurityRequirement("listWorkflows"),
        },
      }
    )
    .get(
      "/api/workflows/:workflowId",
      async (context) => {
        const { params, set } = context
        const sixb = requireRequestSixb(context)
        // Non-runnable workflows are hidden as 404 (existence-hiding), matching
        // the object/action read routes.
        const workflow = sixb.workflows.getById(params.workflowId)
        if (!workflow) {
          set.status = 404
          return { error: "Workflow not found" }
        }

        return serializeWorkflow(
          workflow,
          await getLatestWorkflowRun(sixb, workflow.id),
          host.definitions.folders.workflows?.get(workflow.id)
        )
      },
      {
        params: WorkflowParamsSchema,
        response: { 200: WorkflowSchema, 404: ErrorResponseSchema },
        detail: {
          summary: "Get workflow metadata",
          tags: [OPENAPI_TAGS.workflows.name],
          operationId: "getWorkflow",
          security: accessTokenSecurityRequirement("getWorkflow"),
        },
      }
    )
    .get(
      "/api/workflow-interventions",
      async (context) => {
        const { query, set } = context
        const sixb = requireRequestSixb(context)
        try {
          const parsed = WorkflowInterventionsQuerySchema.parse(query)
          const limit = parseOptionalInt(parsed.limit)
          const offset = parseOptionalInt(parsed.offset)
          const storage = host.storage.workflowInterventions
          if (!storage) {
            return unconfiguredStorageResponse(set, "Workflow intervention storage")
          }

          const result = await sixb.workflows.interventions.list({
            workflowId: parsed.workflowId,
            workflowRunId: parsed.workflowRunId,
            nodeRunId: parsed.nodeRunId,
            nodeId: parsed.nodeId,
            nodeKey: parsed.nodeKey,
            interventionId: parsed.interventionId,
            statuses: parsed.status ? [parsed.status] : undefined,
            requestedAfter: parseDate(parsed.requestedAfter),
            requestedBefore: parseDate(parsed.requestedBefore),
            limit,
            offset,
            order: parsed.order,
          })

          return WorkflowInterventionListResponseSchema.parse({
            interventions: result.interventions.map(serializeWorkflowIntervention),
            hasMore: result.hasMore,
            total: result.total,
          })
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        query: WorkflowInterventionsQuerySchema,
        response: {
          200: WorkflowInterventionListResponseSchema,
          400: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "List workflow interventions",
          tags: [OPENAPI_TAGS.workflowInterventions.name],
          operationId: "listWorkflowInterventions",
        },
      }
    )
    .get(
      "/api/workflow-interventions/:interventionId",
      async (context) => {
        const { params, set } = context
        const sixb = requireRequestSixb(context)
        try {
          const storage = host.storage.workflowInterventions
          if (!storage) {
            return unconfiguredStorageResponse(set, "Workflow intervention storage")
          }

          const intervention = await sixb.workflows.interventions.getById(params.interventionId)
          if (!intervention) {
            set.status = 404
            return { error: "Workflow intervention not found" }
          }

          return WorkflowInterventionSchema.parse(serializeWorkflowIntervention(intervention))
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: WorkflowInterventionParamsSchema,
        response: {
          200: WorkflowInterventionSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Get workflow intervention detail",
          tags: [OPENAPI_TAGS.workflowInterventions.name],
          operationId: "getWorkflowIntervention",
        },
      }
    )
    .post(
      "/api/workflow-interventions/:interventionId/submit",
      async (context) => {
        const { params, body, set } = context
        const sixb = requireRequestSixb(context)
        try {
          const storage = host.storage.workflowInterventions
          if (!storage) {
            return unconfiguredStorageResponse(set, "Workflow intervention storage")
          }

          const intervention = await sixb.workflows.interventions.getById(params.interventionId)
          if (!intervention) {
            set.status = 404
            return { error: "Workflow intervention not found" }
          }
          assertPendingIntervention(intervention)

          const workflow = sixb.workflows.getById(intervention.workflowId)
          if (!workflow) {
            set.status = 404
            return { error: "Workflow not found" }
          }

          const node = await requireUnchangedInterventionNode(host, workflow, intervention)
          const parsedBody = SubmitWorkflowInterventionBodySchema.parse(body)
          const response = snapshotWorkflowInterventionResponse({
            workflowId: workflow.id,
            intervention: node.intervention,
            value: parsedBody.response,
            valueTypesById: host.definitions.ontology.getValueTypesById(),
          })
          assertValidFileRefs(
            parsedBody.response,
            `Workflow "${workflow.id}" intervention "${node.intervention.id}" response`
          )

          const { submitted, woken } = await host.storage.transaction(async (tx) => {
            if (!tx.workflowInterventions || !tx.workflowRuns) {
              throw new Error("[SixbServer] Workflow storage disappeared during submission.")
            }

            const submitted = await tx.workflowInterventions.submit({
              projectId: host.id,
              id: intervention.id,
              response,
              submittedBy: serializePrincipal(requestActor(sixb)),
            })

            // The run is due from this commit on, so a lost resume job only delays it.
            const woken = await tx.workflowRuns.wake({
              projectId: host.id,
              id: submitted.workflowRunId,
              nodeRunId: submitted.nodeRunId,
            })
            if (!woken) {
              // The answer rolls back with this: a run that ended has nothing to resume with it.
              throw new Error(
                `[SixbServer] Workflow run '${submitted.workflowRunId}' no longer waits for this review; it has ended.`
              )
            }

            return { submitted, woken }
          })

          // A wake that moved nothing has its resume asked for already.
          const job = woken.earlier
            ? await enqueueWorkflowResume(host.queues.workflows, {
                projectId: host.id,
                run: woken.run,
              }).catch((error: unknown) => {
                console.error(
                  `[SixbServer] Could not queue the resume of workflow run '${submitted.workflowRunId}'; the runs pass will.`,
                  error
                )
                return undefined
              })
            : undefined

          await emitWorkflowInterventionSubmitted(host, submitted)

          set.status = 202
          return SubmitWorkflowInterventionResponseSchema.parse({
            intervention: serializeWorkflowIntervention(submitted),
            jobId: job?.id ?? "",
          })
        } catch (error) {
          if (error instanceof NewerReleaseRunError) {
            set.status = 503
            set.headers["retry-after"] = "60"
            return { error: error.message }
          }

          return handleRouteError(error, set)
        }
      },
      {
        params: WorkflowInterventionParamsSchema,
        body: SubmitWorkflowInterventionBodySchema,
        response: {
          202: SubmitWorkflowInterventionResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: codedErrorResponseSchema(["workflow.definition_changed"]),
          501: ErrorResponseSchema,
          503: ErrorResponseSchema,
        },
        detail: {
          summary: "Submit a workflow intervention response",
          tags: [OPENAPI_TAGS.workflowInterventions.name],
          operationId: "submitWorkflowIntervention",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .post(
      "/api/workflow-interventions/:interventionId/cancel",
      async (context) => {
        const { params, body, set } = context
        const sixb = requireRequestSixb(context)
        try {
          const interventionStorage = host.storage.workflowInterventions
          if (!interventionStorage) {
            return unconfiguredStorageResponse(set, "Workflow intervention storage")
          }

          const runStorage = host.storage.workflowRuns
          if (!runStorage) {
            return unconfiguredStorageResponse(set, "Workflow run storage")
          }

          const intervention = await sixb.workflows.interventions.getById(params.interventionId)
          if (!intervention) {
            set.status = 404
            return { error: "Workflow intervention not found" }
          }
          assertPendingIntervention(intervention)

          // A deploy may have moved the review's node, or removed the workflow: it still cancels.
          const workflow = sixb.workflows.getById(intervention.workflowId)

          const run = await sixb.workflows.runs.getById(intervention.workflowRunId)
          if (!run) {
            set.status = 404
            return { error: "Workflow run not found" }
          }
          if (run.status !== "waiting") {
            set.status = 400
            return { error: "Workflow run is not waiting" }
          }

          const nodeRun = await runStorage.nodes.getById({
            projectId: host.id,
            id: intervention.nodeRunId,
          })
          if (!nodeRun) {
            set.status = 404
            return { error: "Workflow node run not found" }
          }
          if (nodeRun.status !== "waiting") {
            set.status = 400
            return { error: "Workflow node run is not waiting" }
          }

          CancelWorkflowInterventionBodySchema.parse(body ?? {})
          const cancelledAt = new Date()
          const cancellationMessage = "Workflow intervention cancelled."
          const { cancelled, cancelledNode, cancelledRun } = await host.storage.transaction(
            async (tx) => {
              if (!tx.workflowInterventions || !tx.workflowRuns) {
                throw new Error("[SixbServer] Workflow storage disappeared during cancellation.")
              }
              const cancelled = await tx.workflowInterventions.cancel({
                projectId: host.id,
                id: intervention.id,
                cancelledAt,
                cancelledBy: serializePrincipal(requestActor(sixb)),
              })
              const cancelledNode = await tx.workflowRuns.nodes.finish({
                projectId: host.id,
                id: intervention.nodeRunId,
                status: "cancelled",
                finishedAt: cancelledAt,
                error: toWorkflowCancellationFailure({
                  message: cancellationMessage,
                  at: cancelledAt,
                  workflowId: intervention.workflowId,
                  runId: intervention.workflowRunId,
                  nodeRunId: intervention.nodeRunId,
                }),
              })
              const cancelledRun = await tx.workflowRuns.finish({
                projectId: host.id,
                id: intervention.workflowRunId,
                status: "cancelled",
                finishedAt: cancelledAt,
                error: toWorkflowCancellationFailure({
                  message: cancellationMessage,
                  at: cancelledAt,
                  workflowId: intervention.workflowId,
                  runId: intervention.workflowRunId,
                }),
              })
              return { cancelled, cancelledNode, cancelledRun }
            }
          )

          await emitWorkflowInterventionCancelled({
            host,
            workflow,
            intervention: cancelled,
            node: cancelledNode,
            run: cancelledRun,
          })
          await wakeAfterWorkflowRunEnded(host.queues.workflows, runStorage, cancelledRun)

          return CancelWorkflowInterventionResponseSchema.parse({
            intervention: serializeWorkflowIntervention(cancelled),
          })
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: WorkflowInterventionParamsSchema,
        body: CancelWorkflowInterventionBodySchema,
        response: {
          200: CancelWorkflowInterventionResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Cancel a workflow intervention",
          tags: [OPENAPI_TAGS.workflowInterventions.name],
          operationId: "cancelWorkflowIntervention",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .get(
      "/api/workflow-runs",
      async (context) => {
        const { query, set } = context
        const sixb = requireRequestSixb(context)
        try {
          const parsed = WorkflowRunsQuerySchema.parse(query)
          const limit = parseOptionalInt(parsed.limit)
          const offset = parseOptionalInt(parsed.offset)
          const storage = host.storage.workflowRuns
          if (!storage) {
            return unconfiguredStorageResponse(set, "Workflow run storage")
          }

          const result = await sixb.workflows.runs.list({
            workflowId: parsed.workflowId,
            ...(parsed.parentRunId === undefined ? {} : { parentRunId: parsed.parentRunId }),
            ...(parsed.parentNodeRunId === undefined
              ? {}
              : { parentNodeRunId: parsed.parentNodeRunId }),
            ...(parsed.removedWorkflows === "true" ? { removedWorkflows: true } : {}),
            statuses: parsed.status ? [parsed.status] : undefined,
            startedAfter: parseDate(parsed.startedAfter),
            startedBefore: parseDate(parsed.startedBefore),
            limit,
            offset,
            order: parsed.order,
          })

          return {
            runs: result.runs.map(serializeWorkflowRunSummary),
            hasMore: result.hasMore,
            total: result.total,
          }
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        query: WorkflowRunsQuerySchema,
        response: {
          200: WorkflowRunListResponseSchema,
          400: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "List workflow run history",
          tags: [OPENAPI_TAGS.workflowRuns.name],
          operationId: "listWorkflowRuns",
          security: accessTokenSecurityRequirement("listWorkflowRuns"),
        },
      }
    )
    .get(
      "/api/workflow-runs/:runId",
      async (context) => {
        const { params, set } = context
        const { agentExecution } = requestAuthState(context)
        const sixb = requireRequestSixb(context)
        try {
          const storage = host.storage.workflowRuns
          if (!storage) {
            return unconfiguredStorageResponse(set, "Workflow run storage")
          }

          const run = await sixb.workflows.runs.getById(params.runId)
          if (!run) {
            set.status = 404
            return { error: "Workflow run not found" }
          }

          const serializedRun = {
            ...serializeWorkflowRunDetail(run),
            ...(await waitingBehind(host, storage, run)),
            ...(await retryPlan(host, storage, run)),
          }

          if (agentExecution) {
            return WorkflowRunDetailResponseSchema.parse({ run: serializedRun, nodes: [] })
          }
          const flow = await runFlow(host, storage, run)

          const nodes = await sixb.workflows.runs.listNodes(run.id, { order: "asc" })
          if (!nodes) {
            throw new Error(
              `[SixbServer] Authorized workflow run '${run.id}' lost its execution view.`
            )
          }

          return WorkflowRunDetailResponseSchema.parse({
            run: serializedRun,
            nodes: await Promise.all(
              nodes.nodes.map((node) => serializeWorkflowNodeRunWithChildren(storage, node))
            ),
            ...flow,
          })
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: WorkflowRunParamsSchema,
        response: {
          200: WorkflowRunDetailResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Get workflow run detail",
          tags: [OPENAPI_TAGS.workflowRuns.name],
          operationId: "getWorkflowRun",
          security: accessTokenSecurityRequirement("getWorkflowRun"),
        },
      }
    )
    .get(
      "/api/workflow-runs/:runId/nodes/:nodeKey/agent-execution",
      async (context) => {
        const { params, set } = context
        const sixb = requireRequestSixb(context)
        try {
          const storage = host.storage.workflowRuns
          if (!storage) {
            return unconfiguredStorageResponse(set, "Workflow run storage")
          }
          const run = await sixb.workflows.runs.getById(params.runId)
          if (!run) {
            set.status = 404
            return { error: "Workflow agent execution not found" }
          }
          const listed = await sixb.workflows.runs.listNodes(run.id, {
            nodeKey: params.nodeKey,
            limit: 1,
            order: "asc",
          })
          const node = listed?.nodes[0]
          const execution = node?.nodeType === "agent" ? node.agentExecution : undefined
          if (!execution) {
            set.status = 404
            return { error: "Workflow agent execution not found" }
          }
          return WorkflowAgentNodeExecutionSchema.parse(serializeWorkflowAgentExecution(execution))
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: WorkflowNodeFileContentParamsSchema,
        response: {
          200: WorkflowAgentNodeExecutionSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Get workflow agent node execution detail",
          tags: [OPENAPI_TAGS.workflowRuns.name],
          operationId: "getWorkflowAgentNodeExecution",
          security: accessTokenSecurityRequirement("getWorkflowAgentNodeExecution"),
        },
      }
    )
    .post(
      "/api/workflow-runs/:runId/cancel",
      async (context) => {
        const { params, body, set } = context
        const sixb = requireRequestSixb(context)
        try {
          CancelWorkflowRunBodySchema.parse(body ?? {})
          const storage = host.storage.workflowRuns
          if (!storage) {
            return unconfiguredStorageResponse(set, "Workflow run storage")
          }
          const existing = await sixb.workflows.runs.getById(params.runId)
          if (!existing) {
            set.status = 404
            return { error: "Workflow run not found" }
          }
          // A deploy may have removed the workflow: its runs can still be cancelled.
          const workflow = sixb.workflows.getById(existing.workflowId)
          if (existing.status === "cancelled") {
            const nodes = await sixb.workflows.runs.listNodes(existing.id, { order: "asc" })
            if (!nodes) {
              throw new Error(
                `[SixbServer] Authorized workflow run '${existing.id}' lost its execution view.`
              )
            }
            return CancelWorkflowRunResponseSchema.parse({
              run: serializeWorkflowRunDetail(existing),
              nodes: nodes.nodes.map(serializeWorkflowNodeRun),
            })
          }
          if (existing.status === "succeeded" || existing.status === "failed") {
            set.status = 400
            return { error: `Workflow run is already ${existing.status}` }
          }
          const cancelledAt = new Date()
          const cancellationMessage = "Workflow run cancelled."
          const result = await cancelWorkflowRunWithWaits(host.storage, {
            projectId: host.id,
            runId: existing.id,
            cancelledAt,
            cancelledBy: serializePrincipal(requestActor(sixb)),
            error: toWorkflowCancellationFailure({
              message: cancellationMessage,
              at: cancelledAt,
              workflowId: existing.workflowId,
              runId: existing.id,
            }),
            agentError: (node) =>
              toAgentCancellationFailure({
                message: cancellationMessage,
                at: cancelledAt,
                agentStepId: node.nodeId,
                workflowId: existing.workflowId,
                runId: existing.id,
                nodeRunId: node.id,
              }),
          })

          await emitWorkflowRunCancelled({ host, workflow, ...result })
          await wakeAfterWorkflowRunEnded(host.queues.workflows, storage, result.run)

          // The run is fenced: it starts no child from here, and a claim refuses its queued ones.
          // What it started ends on a worker, in batches, from the job its end asked for.
          const agentNodes = result.nodes.filter((cancelled) => cancelled.nodeType === "agent")
          for (const node of agentNodes) {
            await publishAgentRunCancel(host.broker, {
              projectId: host.id,
              runId: node.id,
            }).catch((error) => {
              console.error(
                `[SixbServer] Could not signal cancellation for workflow agent node '${node.id}'.`,
                error
              )
            })
          }
          const nodes = await sixb.workflows.runs.listNodes(existing.id, { order: "asc" })
          if (!nodes) {
            throw new Error(
              `[SixbServer] Authorized workflow run '${existing.id}' lost its execution view.`
            )
          }
          return CancelWorkflowRunResponseSchema.parse({
            run: serializeWorkflowRunDetail({
              ...result.run,
              ...(existing.requestedBy === undefined ? {} : { requestedBy: existing.requestedBy }),
            }),
            nodes: nodes.nodes.map(serializeWorkflowNodeRun),
          })
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: WorkflowRunParamsSchema,
        body: CancelWorkflowRunBodySchema,
        response: {
          200: CancelWorkflowRunResponseSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Cancel a workflow run",
          tags: [OPENAPI_TAGS.workflowRuns.name],
          operationId: "cancelWorkflowRun",
          security: accessTokenSecurityRequirement("cancelWorkflowRun"),
        },
      }
    )
    .post(
      "/api/workflow-runs/:runId/retry",
      async (context) => {
        const { params, body, set } = context
        const sixb = requireRequestSixb(context)
        try {
          RetryWorkflowRunBodySchema.parse(body ?? {})
          if (!host.storage.workflowRuns) {
            return unconfiguredStorageResponse(set, "Workflow run storage")
          }

          const retried = await sixb.workflows.runs.retry(params.runId)
          if (!retried) {
            set.status = 404
            return { error: "Workflow run not found" }
          }

          set.status = 202
          return RetryWorkflowRunResponseSchema.parse({
            run: serializeWorkflowRunDetail(retried.run),
            nodeIndex: retried.nodeIndex,
          })
        } catch (error) {
          if (error instanceof WorkflowRunRetryError) {
            set.status = 409
            return { error: error.message, reason: error.reason }
          }

          return handleRouteError(error, set)
        }
      },
      {
        params: WorkflowRunParamsSchema,
        body: RetryWorkflowRunBodySchema,
        response: {
          202: RetryWorkflowRunResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: RetryWorkflowRunRefusedSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Retry a failed workflow run where it failed",
          tags: [OPENAPI_TAGS.workflowRuns.name],
          operationId: "retryWorkflowRun",
          security: accessTokenSecurityRequirement("retryWorkflowRun"),
        },
      }
    )
    .get(
      "/api/workflow-runs/:runId/files/content",
      (context) => workflowRunFileContentResponse(host, context),
      {
        params: WorkflowRunParamsSchema,
        query: WorkflowRunFileContentQuerySchema,
        error: handleFileContentQueryValidationError,
        detail: {
          summary: "Get workflow run file content",
          tags: ["Workflows"],
          operationId: "getWorkflowRunFileContent",
          security: accessTokenSecurityRequirement("getWorkflowRunFileContent"),
          responses: fileContentGetResponses({ optionalStorage: true }),
        },
      }
    )
    .head(
      "/api/workflow-runs/:runId/files/content",
      (context) => workflowRunFileContentResponse(host, context, { head: true }),
      {
        params: WorkflowRunParamsSchema,
        query: WorkflowRunFileContentQuerySchema,
        error: handleFileContentQueryValidationError,
        detail: {
          summary: "Head workflow run file content",
          tags: ["Workflows"],
          operationId: "headWorkflowRunFileContent",
          security: accessTokenSecurityRequirement("headWorkflowRunFileContent"),
          responses: fileContentHeadResponses({ optionalStorage: true }),
        },
      }
    )
    .get(
      "/api/workflow-runs/:runId/nodes/:nodeKey/files/content",
      (context) => workflowNodeFileContentResponse(host, context),
      {
        params: WorkflowNodeFileContentParamsSchema,
        query: WorkflowNodeFileContentQuerySchema,
        error: handleFileContentQueryValidationError,
        detail: {
          summary: "Get workflow node run file content",
          tags: ["Workflows"],
          operationId: "getWorkflowNodeRunFileContent",
          security: accessTokenSecurityRequirement("getWorkflowNodeRunFileContent"),
          responses: fileContentGetResponses({ optionalStorage: true }),
        },
      }
    )
    .head(
      "/api/workflow-runs/:runId/nodes/:nodeKey/files/content",
      (context) => workflowNodeFileContentResponse(host, context, { head: true }),
      {
        params: WorkflowNodeFileContentParamsSchema,
        query: WorkflowNodeFileContentQuerySchema,
        error: handleFileContentQueryValidationError,
        detail: {
          summary: "Head workflow node run file content",
          tags: ["Workflows"],
          operationId: "headWorkflowNodeRunFileContent",
          security: accessTokenSecurityRequirement("headWorkflowNodeRunFileContent"),
          responses: fileContentHeadResponses({ optionalStorage: true }),
        },
      }
    )
    .post(
      "/api/workflows/:workflowId/runs",
      async (context) => {
        const { params, body, set } = context
        const sixb = requireRequestSixb(context)
        try {
          if (!host.storage.workflowRuns) {
            return unconfiguredStorageResponse(set, "Workflow run storage")
          }

          const parsedBody = RequestWorkflowRunBodySchema.parse(body)
          const input = {
            workflowId: params.workflowId,
            input: parsedBody.input ?? {},
            ...(parsedBody.runId === undefined ? {} : { runId: parsedBody.runId }),
            source: { type: "manual" } as const,
          }
          const result = await sixb.workflows.requestById(input)

          set.status = 202
          return RequestWorkflowRunResponseSchema.parse({
            runId: result.runId,
            jobId: result.jobId ?? "",
            workflowId: result.workflowId,
            queuedAt: result.queuedAt,
          })
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: WorkflowParamsSchema,
        body: RequestWorkflowRunBodySchema,
        response: {
          202: RequestWorkflowRunResponseSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Request a workflow run",
          tags: [OPENAPI_TAGS.workflowRuns.name],
          operationId: "requestWorkflowRun",
          security: accessTokenSecurityRequirement("requestWorkflowRun"),
        },
      }
    )
}
