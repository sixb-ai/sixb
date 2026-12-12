import { SIXB_ERROR_CODES } from "@sixb/core/internal/errors"
import {
  ACTION_RUN_FAILURE_CODES,
  ACTION_RUN_PHASES,
  type ActionRunFailure,
  type WorkflowRunSimulation,
} from "@sixb/core/storage"
import { z } from "zod"
import {
  codedErrorResponseSchema,
  DefinitionFolderSchema,
  JsonValueSchema,
  sixbFailureSchema,
} from "./common"
import { ActionParamSchema } from "./ontology"

export const ActionIdParamsSchema = z.object({
  actionId: z.string().min(1),
})

export const ActionRunIdParamsSchema = z.object({
  runId: z.string().min(1),
})

export const ActionSubjectSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("none"),
  }),
  z.object({
    kind: z.literal("object"),
    objectTypeId: z.string().min(1),
    primaryId: z.string().min(1),
  }),
])

/**
 * On a branch, what the writeback does instead of the action's `.simulate()`: answer with
 * `writeback`, fail with `fail`, or, with `false`, run for real through production's connections.
 * Production refuses a reply or a failure, and ignores `false`.
 */
export const ActionRunSimulationSchema = z.union([
  z.object({ writeback: JsonValueSchema }).strict(),
  z.object({ fail: z.string().trim().min(1) }).strict(),
  z.literal(false),
])

/**
 * On a branch, what the writebacks of the actions a run's steps request do, by step key: an action
 * step's `{ writeback }`, `{ fail }` or `false`, or a child step's own decision. The server checks
 * it against the workflow.
 */
export const WorkflowRunSimulationSchema: z.ZodType<WorkflowRunSimulation> = z.lazy(() =>
  z.record(z.union([ActionRunSimulationSchema, WorkflowRunSimulationSchema]))
)

export const RequestActionBodySchema = z.object({
  subject: ActionSubjectSchema.optional(),
  params: z.record(z.unknown()).optional(),
  runId: z.string().min(1).optional(),
  simulate: ActionRunSimulationSchema.optional(),
})

/**
 * A request reused the run id of a run this server is still executing, or decided the writeback of
 * a run that production calls.
 */
export const ActionRequestConflictResponseSchema = codedErrorResponseSchema([
  "action.run_in_progress",
  "action.simulated_in_production",
])

/**
 * An unexpected failure. It can follow a run that started: requesting the same `runId` again
 * returns the run's record if it was written, and runs it again otherwise.
 */
export const ActionRequestFailedResponseSchema = codedErrorResponseSchema(SIXB_ERROR_CODES)

/** The server is stopping and refused the request before starting anything. */
export const RuntimeStoppingResponseSchema = codedErrorResponseSchema(["runtime.stopping"])

export const ActionCatalogItemSchema = z.object({
  id: z.string(),
  folder: DefinitionFolderSchema,
  name: z.string(),
  description: z.string().optional(),
  objectTypeId: z.string().optional(),
  params: z.array(ActionParamSchema),
  phases: z.object({
    validate: z.boolean(),
    writeback: z.boolean(),
    /** Whether a branch can run the action: its writeback declares what to answer there instead. */
    simulate: z.boolean(),
    edits: z.boolean(),
    effects: z.boolean(),
  }),
})

export const ActionDetailSchema = ActionCatalogItemSchema.extend({
  /** Strict JSON Schema for the params object accepted by an Action request. */
  inputSchema: z.record(z.unknown()),
})

/** How a run ended: a run is recorded once, when it ends. */
export const ActionRunStatusSchema = z.enum(["succeeded", "failed"])

export const ActionRunPhaseSchema = z.enum(ACTION_RUN_PHASES)

export const ActionRunsQuerySchema = z.object({
  actionId: z.string().optional(),
  status: ActionRunStatusSchema.optional(),
  objectTypeId: z.string().optional(),
  primaryId: z.string().optional(),
  startedAfter: z.string().optional(),
  startedBefore: z.string().optional(),
  limit: z.string().optional(),
  offset: z.string().optional(),
  order: z.enum(["asc", "desc"]).optional(),
})

export const ActionRunFailureSchema: z.ZodType<ActionRunFailure> = sixbFailureSchema(
  ACTION_RUN_FAILURE_CODES
).extend({
  details: z.object({
    actionId: z.string(),
    runId: z.string(),
    phase: ActionRunPhaseSchema,
  }),
})

const ActionRunWritebackFailureSchema: z.ZodType<ActionRunFailure<"writeback">> = sixbFailureSchema(
  ACTION_RUN_FAILURE_CODES
).extend({
  details: z.object({
    actionId: z.string(),
    runId: z.string(),
    phase: z.literal("writeback"),
  }),
})

const ActionRunEffectsFailureSchema: z.ZodType<ActionRunFailure<"effects">> = sixbFailureSchema(
  ACTION_RUN_FAILURE_CODES
).extend({
  details: z.object({
    actionId: z.string(),
    runId: z.string(),
    phase: z.literal("effects"),
  }),
})

export const ActionRunSummarySchema = z.object({
  id: z.string(),
  projectId: z.string(),
  actionId: z.string(),
  subject: ActionSubjectSchema,
  status: ActionRunStatusSchema,
  /** The last phase the run reached. */
  phase: ActionRunPhaseSchema,
  startedAt: z.string(),
  finishedAt: z.string(),
  error: ActionRunFailureSchema.optional(),
})

const ActionRunWritebackRecordSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("succeeded"),
    completedAt: z.string(),
    result: JsonValueSchema,
  }),
  z.object({
    status: z.literal("failed"),
    completedAt: z.string(),
    error: ActionRunWritebackFailureSchema,
  }),
  // On a branch, which calls no external system: the edits used a simulated reply.
  z.object({
    status: z.literal("simulated"),
    completedAt: z.string(),
    result: JsonValueSchema,
    /**
     * Where the simulated reply came from: the action, through its `.simulate()` or with no reply
     * for a writeback that returns nothing, or the run's request.
     */
    source: z.enum(["declared", "request"]),
  }),
])

const ActionRunEffectsRecordSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("succeeded"),
    completedAt: z.string(),
  }),
  z.object({
    status: z.literal("failed"),
    completedAt: z.string(),
    error: ActionRunEffectsFailureSchema,
  }),
  // On a branch, which sends nothing.
  z.object({
    status: z.literal("skipped"),
    completedAt: z.string(),
  }),
])

export const ActionRunDetailSchema = ActionRunSummarySchema.extend({
  params: z.record(z.unknown()),
  /** What the request decided for the writeback on a branch, when it decided. */
  simulate: ActionRunSimulationSchema.optional(),
  writeback: ActionRunWritebackRecordSchema.optional(),
  effects: ActionRunEffectsRecordSchema.optional(),
})

export const ActionRunListResponseSchema = z.object({
  runs: z.array(ActionRunSummarySchema),
  hasMore: z.boolean(),
  total: z.number(),
})
