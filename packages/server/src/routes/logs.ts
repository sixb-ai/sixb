import { logLevelsAtOrAbove, type SixbHostView } from "@sixb/core"
import type { Elysia } from "elysia"
import { accessTokenSecurityRequirement } from "../auth/access-token-boundary"
import { requireRequestSixb } from "../auth/scope"
import { OPENAPI_TAGS } from "../openapi/tags"
import { ErrorResponseSchema } from "../schemas/common"
import {
  DEFAULT_LOGS_PAGE_LIMIT,
  LogDayQuerySchema,
  LogDayResponseSchema,
  LogsQuerySchema,
  LogsResponseSchema,
} from "../schemas/logs"
import { handleRouteError, toIsoString } from "../utils/http"
import { queryText } from "../utils/query-text"

const QUARTER_HOUR_MS = 15 * 60_000
const DAY_MS = 24 * 60 * 60_000

export function registerLogRoutes(app: Elysia, _host: SixbHostView) {
  registerLogDayRoute(app)

  return app.get(
    "/api/logs",
    async (context) => {
      const { query, set } = context
      const sixb = requireRequestSixb(context)

      try {
        const parsed = LogsQuerySchema.parse(query)
        const run =
          parsed.kind !== undefined && parsed.runId !== undefined
            ? { kind: parsed.kind, id: parsed.runId }
            : undefined
        const levels = parsed.level ? logLevelsAtOrAbove(parsed.level) : parsed.levels
        const input = {
          kinds: parsed.kind ? [parsed.kind] : undefined,
          limit: parsed.limit ?? DEFAULT_LOGS_PAGE_LIMIT,
          levels,
          run,
          search: parsed.search,
          from: parsed.from ? new Date(parsed.from) : undefined,
          to: parsed.to ? new Date(parsed.to) : undefined,
        }
        const page =
          parsed.direction === "backward"
            ? await sixb.logs.tail({ ...input, beforeCursor: parsed.beforeCursor })
            : await sixb.logs.read({ ...input, afterCursor: parsed.afterCursor })

        return {
          count: page.lines.length,
          lines: [...page.lines],
          cursor: page.cursor,
          hasMore: page.hasMore,
        }
      } catch (error) {
        return handleRouteError(error, set)
      }
    },
    {
      transform: queryText("search"),
      query: LogsQuerySchema,
      response: {
        200: LogsResponseSchema,
        400: ErrorResponseSchema,
        403: ErrorResponseSchema,
      },
      detail: {
        summary: "Read run logs",
        tags: [OPENAPI_TAGS.logs.name],
        operationId: "listLogs",
        security: accessTokenSecurityRequirement("listLogs"),
      },
    }
  )
}

function registerLogDayRoute(app: Elysia) {
  app.get(
    "/api/logs/day",
    async (context) => {
      try {
        const { kind, search } = context.query
        const to = new Date()
        const from = new Date(to.getTime() - DAY_MS)
        const counts = await requireRequestSixb(context).logs.count({
          kinds: kind ? [kind] : undefined,
          search,
          from,
          to,
          everyMs: QUARTER_HOUR_MS,
        })

        return {
          from: toIsoString(from),
          to: toIsoString(to),
          counts: counts.map((count) => ({ ...count, from: toIsoString(count.from) })),
        }
      } catch (error) {
        return handleRouteError(error, context.set)
      }
    },
    {
      transform: queryText("search"),
      query: LogDayQuerySchema,
      response: { 200: LogDayResponseSchema, 403: ErrorResponseSchema },
      detail: {
        summary: "Count the last 24 hours of run logs",
        description: "By quarter of an hour and by level.",
        tags: [OPENAPI_TAGS.logs.name],
        operationId: "getLogDay",
        security: accessTokenSecurityRequirement("getLogDay"),
      },
    }
  )
}
