import { WORKFLOW_WAIT_REASONS } from "@sixb/core/internal/storage"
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
import { RulePredicateSchema } from "./rules"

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

export const WorkflowInterventionParamsSchema = z.object({
  interventionId: z.string().min(1),
})

export const WorkflowRunStatusSchema = z.enum([
  "queued",
  "running",
  "waiting",
  "succeeded",
  "failed",
  "cancelled",
])

export const WorkflowInterventionStatusSchema = z.enum([
  "pending",
  "submitted",
  "cancelled",
  "expired",
])

export const WorkflowRunsQuerySchema = z.object({
  workflowId: z.string().optional(),
  /** The runs this run's workflow nodes started. */
  parentRunId: z.string().optional(),
  /** The runs one node of a run started: its node run id. */
  parentNodeRunId: z.string().optional(),
  /** `true`: only the runs still in progress of workflows no longer deployed. */
  removedWorkflows: z.enum(["true", "false"]).optional(),
  status: WorkflowRunStatusSchema.optional(),
  startedAfter: z.string().optional(),
  startedBefore: z.string().optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
  order: z.enum(["asc", "desc"]).optional(),
})

export const WorkflowInterventionsQuerySchema = z.object({
  workflowId: z.string().optional(),
  workflowRunId: z.string().optional(),
  nodeRunId: z.string().optional(),
  nodeId: z.string().optional(),
  nodeKey: z.string().optional(),
  interventionId: z.string().optional(),
  status: WorkflowInterventionStatusSchema.optional(),
  requestedAfter: z.string().optional(),
  requestedBefore: z.string().optional(),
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

export const SubmitWorkflowInterventionBodySchema = z.object({
  response: WorkflowIOSnapshotSchema,
})

export const CancelWorkflowInterventionBodySchema = z.object({}).default({})

const WorkflowTriggerSchema = z.object({
  type: z.literal("schedule"),
  scheduleId: z.string(),
})

const WorkflowNodeSchema = z
  .union([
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
      type: z.literal("intervention"),
      id: z.string(),
      key: z.string(),
      input: WorkflowIOSnapshotSchema,
      response: WorkflowIOSnapshotSchema,
      description: z.string().optional(),
    }),
    z.object({
      type: z.literal("agent"),
      id: z.string(),
      key: z.string(),
      input: WorkflowIOSnapshotSchema,
      output: WorkflowIOSnapshotSchema,
    }),
    z.object({
      type: z.literal("sleep"),
      id: z.string(),
      key: z.string(),
      /** Absent when the workflow computes the wake time from its steps. */
      durationMs: z.number().int().positive().optional(),
    }),
    z.object({
      type: z.literal("end"),
      id: z.string(),
      key: z.string(),
    }),
    z.object({
      type: z.literal("workflow"),
      id: z.string(),
      key: z.string(),
      /** The workflow the node starts a run of. */
      workflowId: z.string(),
    }),
    z.object({
      type: z.literal("forEach"),
      id: z.string(),
      key: z.string(),
      /** The workflow the node starts one run of per item. */
      workflowId: z.string(),
      concurrency: z.number().int().positive(),
      results: z.boolean(),
      allowFailures: z.boolean(),
    }),
  ])
  .and(
    z.object({
      /**
       * A node that runs on a condition carries it: the run skips the node when it is false. An end
       * node always has one, and ends the run when it holds.
       */
      condition: RulePredicateSchema.optional(),
    })
  )

/**
 * A workflow's flow as its shape records it: each node's kind, condition and policy, and the
 * workflow's concurrency. What the Console draws, for the workflow as it is and for the version a
 * run ran.
 */
export const WorkflowFlowSchema = z.object({
  nodes: z.array(
    z.object({
      /** A kind this version knows, or one a newer release recorded, kept as it is. */
      type: z.string(),
      id: z.string(),
      key: z.string(),
      condition: RulePredicateSchema.optional(),
      /** A step's attempts in all, its first included. */
      attempts: z.number().int().positive().optional(),
      /** A step's time limit per attempt. */
      timeoutMs: z.number().int().positive().optional(),
      /** The workflow a child or `.forEach()` node runs. */
      workflowId: z.string().optional(),
      /** A `.forEach()`'s runs in progress at once. */
      concurrency: z.number().int().positive().optional(),
      allowFailures: z.boolean().optional(),
      /** A sleep's length; absent for one that sleeps until a time it computes. */
      durationMs: z.number().int().positive().optional(),
      /** The action an action node requests. */
      actionId: z.string().optional(),
    })
  ),
  /** At most `limit` runs in progress at once, per key when `keyed`. */
  concurrency: z
    .object({ limit: z.number().int().positive(), join: z.boolean(), keyed: z.boolean() })
    .optional(),
})

/** Why a waiting run waits, and when it is due once that is known. */
const WorkflowRunWaitSchema = z.object({
  reason: z.enum(WORKFLOW_WAIT_REASONS),
  nodeRunId: z.string(),
  wakeAt: z.string().optional(),
})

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
  /** The object the run is about: the first object reference of its input. */
  subject: z.object({ objectTypeId: z.string(), primaryId: z.string() }).optional(),
  /** For a run a workflow node started: the run that waits on it. */
  parentRunId: z.string().optional(),
  wait: WorkflowRunWaitSchema.optional(),
})

/** Why a failed run can't be retried. */
export const WorkflowRunRetryRefusalSchema = z.enum([
  "not_failed",
  "workflow_removed",
  "workflow_changed",
  "agent_step",
  "replaced",
  "parent_ended",
  "parent_busy",
  "children_active",
])

/** For a failed run: where a retry restarts it, or why it can't. */
const WorkflowRunRetrySchema = z.union([
  z.object({
    retryable: z.literal(true),
    /** The node it restarts at: the one that failed, or the one after the last that ran. */
    nodeIndex: z.number().int().nonnegative(),
    /** That node, as the workflow declares it now; absent when the run failed after its last. */
    node: z.object({ type: z.string(), id: z.string(), key: z.string() }).optional(),
  }),
  z.object({
    retryable: z.literal(false),
    reason: WorkflowRunRetryRefusalSchema,
    message: z.string(),
  }),
])

export const WorkflowRunDetailSchema = WorkflowRunSummarySchema.extend({
  input: WorkflowIOSnapshotSchema,
  output: WorkflowIOSnapshotSchema.optional(),
  /** A queued run held by its workflow's concurrency limit: the runs of its key ahead of it. */
  waitingBehind: z.number().int().positive().optional(),
  /** For a failed run: where a retry restarts it, or why it can't. */
  retry: WorkflowRunRetrySchema.optional(),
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
  nodeType: z.enum([
    "step",
    "action",
    "intervention",
    "agent",
    "sleep",
    "end",
    "workflow",
    "forEach",
  ]),
  nodeId: z.string(),
  nodeKey: z.string(),
  /** `skipped`: the node runs on a condition, which was false. */
  status: z.enum(["running", "waiting", "succeeded", "failed", "cancelled", "skipped"]),
  input: WorkflowIOSnapshotSchema,
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  output: WorkflowIOSnapshotSchema.optional(),
  /**
   * The latest failed attempt's error, until the node succeeds: it stays while the next attempt
   * runs.
   */
  error: WorkflowRunFailureSchema.optional(),
  attempt: z.number().int().positive(),
  /** The errors of the attempts before the latest, oldest first: the most recent ten. */
  earlierErrors: z.array(WorkflowRunFailureSchema).optional(),
  /** For a node a retry of its run restarted: the attempt it restarted on. */
  restartAttempt: z.number().int().min(2).optional(),
  agentExecution: WorkflowAgentNodeExecutionSummarySchema.optional(),
  /** For a node that starts workflow runs: how many it started, by status. */
  children: z
    .object({
      total: z.number().int().nonnegative(),
      queued: z.number().int().nonnegative(),
      running: z.number().int().nonnegative(),
      waiting: z.number().int().nonnegative(),
      succeeded: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
      cancelled: z.number().int().nonnegative(),
    })
    .optional(),
})

export const WorkflowInterventionSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  workflowId: z.string(),
  workflowRunId: z.string(),
  nodeRunId: z.string(),
  nodeIndex: z.number(),
  nodeId: z.string(),
  nodeKey: z.string(),
  interventionId: z.string(),
  input: WorkflowIOSnapshotSchema,
  defaultResponse: WorkflowIOSnapshotSchema,
  status: WorkflowInterventionStatusSchema,
  requestedAt: z.string(),
  expiresAt: z.string().optional(),
  submittedAt: z.string().optional(),
  submittedBy: PrincipalSchema.optional(),
  response: WorkflowIOSnapshotSchema.optional(),
  cancelledAt: z.string().optional(),
  cancelledBy: PrincipalSchema.optional(),
  expiredAt: z.string().optional(),
})

export const WorkflowSchema = z.object({
  id: z.string(),
  folder: DefinitionFolderSchema,
  input: WorkflowIOSnapshotSchema,
  /** What a run returns, for a workflow that declares it. */
  output: WorkflowIOSnapshotSchema.optional(),
  triggers: z.array(WorkflowTriggerSchema),
  nodes: z.array(WorkflowNodeSchema),
  /** Its nodes' kinds, conditions and policies, and its concurrency. */
  flow: WorkflowFlowSchema,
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
  /**
   * The flow the run ran, from the shape it last recorded: `changed` when the workflow deployed
   * now has another, `removed` when it has none. A run that recorded none gets today's.
   */
  flow: WorkflowFlowSchema.extend({
    changed: z.boolean(),
    removed: z.boolean(),
    /** False when the run recorded no shape: this is the workflow as it is now. */
    recorded: z.boolean(),
  }).optional(),
})

export const CancelWorkflowRunResponseSchema = WorkflowRunDetailResponseSchema

export const RetryWorkflowRunBodySchema = z.object({}).default({})

export const RetryWorkflowRunResponseSchema = z.object({
  /** The run, queued again under its id. */
  run: WorkflowRunDetailSchema,
  /** The node it restarts at. */
  nodeIndex: z.number().int().nonnegative(),
})

/** A retry the run's state refused: `reason` says why, `error` what to do instead. */
export const RetryWorkflowRunRefusedSchema = z.object({
  error: z.string(),
  reason: WorkflowRunRetryRefusalSchema,
})

export const WorkflowInterventionListResponseSchema = z.object({
  interventions: z.array(WorkflowInterventionSchema),
  hasMore: z.boolean(),
  total: z.number(),
})

export const SubmitWorkflowInterventionResponseSchema = z.object({
  intervention: WorkflowInterventionSchema,
  jobId: z.string(),
})

export const CancelWorkflowInterventionResponseSchema = z.object({
  intervention: WorkflowInterventionSchema,
})

export const RequestWorkflowRunResponseSchema = z.object({
  runId: z.string(),
  jobId: z.string(),
  workflowId: z.string(),
  queuedAt: z.string(),
})
