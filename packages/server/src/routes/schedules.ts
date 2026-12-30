import type { ScheduleTriggerDefinition, SixbHostView } from "@sixb/core"
import { nextCronOccurrence } from "@sixb/core/internal/schedules"
import type { Elysia } from "elysia"
import { requireRequestSixb } from "../auth/scope"
import { SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT } from "../openapi/security"
import { OPENAPI_TAGS } from "../openapi/tags"
import { ErrorResponseSchema } from "../schemas/common"
import {
  RunScheduleResponseSchema,
  ScheduleParamsSchema,
  ScheduleSchema,
} from "../schemas/schedules"
import { handleRouteError, toIsoString } from "../utils/http"

function serializeTrigger(
  trigger: ScheduleTriggerDefinition,
  projectTimeZone: string,
  canViewSource: boolean
) {
  if (trigger.type === "cron") {
    const { type, expression, timezone } = trigger
    return { type, expression, timeZone: timezone ?? projectTimeZone }
  }

  const { source, condition } = trigger
  return {
    type: trigger.type,
    topic: source.topic,
    eventTypes: [...(source.types ?? [])],
    ...(canViewSource
      ? {
          objectTypeId: source.objectTypeId,
          primaryId: source.primaryId,
          propertyId: source.propertyId,
          linkId: source.linkId,
          datasetId: source.datasetId,
          syncId: source.syncId,
          pipelineId: source.pipelineId,
          connectorId: source.connectorId,
        }
      : {}),
    runStatus: source.runStatus,
    conditional: condition !== undefined,
  }
}

function nextOccurrence(
  trigger: ScheduleTriggerDefinition,
  projectTimeZone: string
): string | undefined {
  if (trigger.type !== "cron") return undefined
  try {
    const { expression, timezone } = trigger
    return toIsoString(nextCronOccurrence(expression, new Date(), timezone ?? projectTimeZone))
  } catch {
    // One that never comes, such as February 30: the scheduler has said so.
    return undefined
  }
}

export function registerScheduleRoutes(app: Elysia, host: SixbHostView) {
  return (
    app
      .get(
        "/api/schedules",
        (context) =>
          requireRequestSixb(context)
            .schedules.listStarts()
            .map(({ schedule, starts, canViewSource, canRun }) => ({
              id: schedule.id,
              folder: host.definitions.folders.schedules?.get(schedule.id),
              trigger: serializeTrigger(schedule.trigger, host.timeZone, canViewSource),
              starts: [...starts],
              nextAt: host.branch ? undefined : nextOccurrence(schedule.trigger, host.timeZone),
              canRun,
            })),
        {
          response: { 200: ScheduleSchema.array() },
          detail: {
            summary: "List schedules, what they start and when they next run",
            description:
              "The schedules that start something you may run, or all of them for whoever manages the project's source. What an event is about, such as a dataset, is named only to whoever may view it.",
            tags: [OPENAPI_TAGS.schedules.name],
            operationId: "listSchedules",
          },
        }
      )
      // What a schedule starts runs as the schedule, not as the caller: that takes
      // `can.manage(project.source)` besides the run grant of all it starts, and stays session-only
      // as running those does. A branch answers 409 for one that starts a sync of connected accounts.
      .post(
        "/api/schedules/:scheduleId/runs",
        async (context) => {
          const { params, set } = context
          const sixb = requireRequestSixb(context)

          if (!sixb.schedules.getById(params.scheduleId)) {
            set.status = 404
            return { error: `Schedule '${params.scheduleId}' was not found.` }
          }

          try {
            const result = await sixb.schedules.run(params.scheduleId)

            set.status = 202
            return result
          } catch (error) {
            return handleRouteError(error, set)
          }
        },
        {
          params: ScheduleParamsSchema,
          response: {
            202: RunScheduleResponseSchema,
            400: ErrorResponseSchema,
            403: ErrorResponseSchema,
            404: ErrorResponseSchema,
            409: ErrorResponseSchema,
          },
          detail: {
            summary: "Run a cron schedule now",
            tags: [OPENAPI_TAGS.schedules.name],
            operationId: "runSchedule",
            security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
          },
        }
      )
  )
}
