import type { DefinitionRunDay } from "@sixb/core"
import type { Elysia } from "elysia"
import { accessTokenSecurityRequirement } from "../auth/access-token-boundary"
import { requireRequestSixb } from "../auth/scope"
import { OPENAPI_TAGS } from "../openapi/tags"
import { ActiveRunsResponseSchema, RunDayQuerySchema, RunDayResponseSchema } from "../schemas/runs"
import { toIsoString } from "../utils/http"

function serializeDefinitionDay({ failing, latest, marks, ...day }: DefinitionRunDay) {
  return {
    ...day,
    failing: failing && { ...failing, since: toIsoString(failing.since) },
    latest: {
      status: latest.status,
      startedAt: toIsoString(latest.startedAt),
      finishedAt: latest.finishedAt && toIsoString(latest.finishedAt),
    },
    marks: marks.map((mark) => ({
      ...mark,
      from: toIsoString(mark.from),
      to: mark.to && toIsoString(mark.to),
    })),
  }
}

export function registerRunRoutes(app: Elysia) {
  return app
    .get(
      "/api/runs/active",
      async (context) => {
        const active = await requireRequestSixb(context).runs.active()
        return {
          runs: active.runs.map((run) => ({ ...run, startedAt: toIsoString(run.startedAt) })),
          total: active.total,
        }
      },
      {
        response: { 200: ActiveRunsResponseSchema },
        detail: {
          summary: "List the runs that have not ended, whatever runs",
          description:
            "Syncs, pipelines, projections, workflows and webhooks. An Action's run is recorded once it ends, and the Agent's runs are in its threads.",
          tags: [OPENAPI_TAGS.runs.name],
          operationId: "listActiveRuns",
          security: accessTokenSecurityRequirement("listActiveRuns"),
        },
      }
    )
    .get(
      "/api/runs/day",
      async (context) => {
        const day = await requireRequestSixb(context).runs.day(context.query.kind)
        return {
          from: toIsoString(day.from),
          to: toIsoString(day.to),
          definitions: day.definitions.map(serializeDefinitionDay),
        }
      },
      {
        query: RunDayQuerySchema,
        response: { 200: RunDayResponseSchema },
        detail: {
          summary: "How the last 24 hours went for each definition of a kind",
          description:
            "The runs that started in them, and those still going. A definition that did not run is left out.",
          tags: [OPENAPI_TAGS.runs.name],
          operationId: "getRunDay",
          security: accessTokenSecurityRequirement("getRunDay"),
        },
      }
    )
}
