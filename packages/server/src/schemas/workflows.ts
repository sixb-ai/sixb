import {
  type SixbFailure,
  WORKFLOW_RUN_FAILURE_CODES,
  type WorkflowRunFailureCode,
} from "@sixb/core/storage"
import { z } from "zod"
import { AgentMessagePartSchema, AgentRunFailureSchema } from "./agents"
import { AiCostSummarySchema } from "./ai-accounting"
import { AiUsageSummarySchema } from "./ai-usage"
import {
  DefinitionFolderSchema,
  JsonValueSchema,
  PrincipalSchema,
  sixbFailureSchema,
} from "./common"

export const WorkflowIOSnapshotSchema = z.record(JsonValueSchema)

const WorkflowRunFailureSchema: z.ZodType<SixbFailure<WorkflowRunFailureCode>> = sixbFailureSchema(
  WORKFLOW_RUN_FAILURE_CODES
)

export const WorkflowParamsSchema = z.object({
  workflowId: z.string().min(1),
})

export const WorkflowRunParamsSchema = z.object({
  runId: z.string().min(1),
})

export const WorkflowRunStatusSchema = z.enum([
  "queued",
  "running",
  "waiting",
  "succeeded",
  "failed",
  "cancelled",
])

export const WorkflowRunsQuerySchema = z.object({
  workflowId: z.string().optional(),
  status: WorkflowRunStatusSchema.optional(),
  startedAfter: z.string().optional(),
  startedBefore: z.string().optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
  order: z.enum(["asc", "desc"]).optional(),
})

export const RequestWorkflowRunBodySchema = z
  .object({
    input: WorkflowIOSnapshotSchema.optional(),
    /** Names the run: a request repeated with the same id returns that run instead of another. */
    runId: z.string().trim().min(1).optional(),
  })
  .default({})

export const CancelWorkflowRunBodySchema = z.object({}).default({})

const WorkflowTriggerSchema = z.object({
  type: z.literal("schedule"),
  scheduleId: z.string(),
})

const WorkflowNodeSchema = z.union([
  z.object({
    type: z.literal("step"),
    id: z.string(),
    key: z.string(),
    input: WorkflowIOSnapshotSchema,
    output: WorkflowIOSnapshotSchema,
  }),
  z.object({
    type: z.literal("action"),
    id: z.string(),
    key: z.string(),
    objectTypeId: z.string().optional(),
    params: WorkflowIOSnapshotSchema,
  }),
  z.object({
    type: z.literal("agent"),
    id: z.string(),
    key: z.string(),
    input: WorkflowIOSnapshotSchema,
    output: WorkflowIOSnapshotSchema,
  }),
])

export const WorkflowRunSummarySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  workflowId: z.string(),
  status: WorkflowRunStatusSchema,
  queuedAt: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  error: WorkflowRunFailureSchema.optional(),
  requestedBy: PrincipalSchema,
})

export const WorkflowRunDetailSchema = WorkflowRunSummarySchema.extend({
  input: WorkflowIOSnapshotSchema,
  output: WorkflowIOSnapshotSchema.optional(),
})

export const WorkflowAgentNodeExecutionSummarySchema = z.object({
  status: z.enum(["queued", "running", "succeeded", "failed", "cancelled"]),
  attempt: z.number().int().nonnegative(),
  modelId: z.string().optional(),
  finishReason: z.string().optional(),
  usage: AiUsageSummarySchema.optional(),
  cost: AiCostSummarySchema.optional(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
})

export const WorkflowAgentFailurePhaseSchema = z.enum(["agent-loop", "structured-finalizer"])

export const WorkflowAgentNodeExecutionSchema = WorkflowAgentNodeExecutionSummarySchema.extend({
  nodeRunId: z.string(),
  prompt: z.string(),
  trace: z.array(AgentMessagePartSchema).optional(),
  diagnostics: z.array(JsonValueSchema).optional(),
  failurePhase: WorkflowAgentFailurePhaseSchema.optional(),
  error: AgentRunFailureSchema.optional(),
  createdAt: z.string(),
})

export const WorkflowNodeRunSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  workflowRunId: z.string(),
  workflowId: z.string(),
  nodeIndex: z.number(),
  nodeType: z.enum(["step", "action", "agent"]),
  nodeId: z.string(),
  nodeKey: z.string(),
  status: z.enum(["running", "waiting", "succeeded", "failed", "cancelled"]),
  input: WorkflowIOSnapshotSchema,
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  output: WorkflowIOSnapshotSchema.optional(),
  error: WorkflowRunFailureSchema.optional(),
  agentExecution: WorkflowAgentNodeExecutionSummarySchema.optional(),
})

export const WorkflowSchema = z.object({
  id: z.string(),
  folder: DefinitionFolderSchema,
  input: WorkflowIOSnapshotSchema,
  triggers: z.array(WorkflowTriggerSchema),
  nodes: z.array(WorkflowNodeSchema),
  latestRun: WorkflowRunSummarySchema.nullable(),
})

export const WorkflowRunListResponseSchema = z.object({
  runs: z.array(WorkflowRunSummarySchema),
  hasMore: z.boolean(),
  total: z.number(),
})

export const WorkflowRunDetailResponseSchema = z.object({
  run: WorkflowRunDetailSchema,
  nodes: z.array(WorkflowNodeRunSchema),
})

export const CancelWorkflowRunResponseSchema = WorkflowRunDetailResponseSchema

export const RequestWorkflowRunResponseSchema = z.object({
  runId: z.string(),
  jobId: z.string(),
  workflowId: z.string(),
  queuedAt: z.string(),
})
