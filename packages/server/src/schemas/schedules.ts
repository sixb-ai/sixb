import { z } from "zod"
import { DefinitionFolderSchema } from "./common"

export const ScheduleParamsSchema = z.object({
  scheduleId: z.string().min(1),
})

const CronTriggerSchema = z.object({
  type: z.literal("cron"),
  expression: z.string(),
  timeZone: z.string().describe("The schedule's own, or else the project's."),
})

const EventTriggerSchema = z.object({
  type: z.literal("event"),
  topic: z.string().optional().describe("Such as `objects`."),
  eventTypes: z
    .array(z.string())
    .describe("Such as `object.updated`. Empty when any event about what it names counts."),
  objectTypeId: z.string().optional(),
  primaryId: z.string().optional(),
  propertyId: z.string().optional(),
  linkId: z.string().optional(),
  datasetId: z.string().optional(),
  syncId: z.string().optional(),
  pipelineId: z.string().optional(),
  connectorId: z.string().optional(),
  runStatus: z.enum(["succeeded", "failed", "cancelled"]).optional(),
  conditional: z
    .boolean()
    .describe("Whether what the event is about must also come to match a condition."),
})

export const ScheduleSchema = z.object({
  id: z.string(),
  folder: DefinitionFolderSchema,
  trigger: z.discriminatedUnion("type", [CronTriggerSchema, EventTriggerSchema]),
  starts: z
    .array(z.object({ kind: z.enum(["sync", "pipeline", "workflow"]), id: z.string() }))
    .describe("What it starts, of what you may run."),
  nextAt: z
    .string()
    .optional()
    .describe("Its next occurrence. Absent on a branch, where no schedule runs on its own clock."),
  canRun: z.boolean().describe("Whether you may run it now."),
})

export const RunScheduleResponseSchema = z.object({
  scheduleId: z.string(),
  /** The occurrence's key, under which its `schedule.triggered` event was appended. */
  occurrenceKey: z.string(),
  triggeredAt: z.string(),
})
