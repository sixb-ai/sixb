import type { SixbHostView } from "@sixb/core"
import type { Elysia } from "elysia"
import { OPENAPI_TAGS } from "../openapi/tags"
import {
  HealthResponseSchema,
  ReadinessResponseSchema,
  StatusResponseSchema,
} from "../schemas/status"

export interface StatusRouteOptions {
  readonly isStopping?: () => boolean
}

export function registerStatusRoutes(
  app: Elysia,
  host: SixbHostView,
  options: StatusRouteOptions = {}
) {
  app.get("/health", () => ({ status: "ok" as const }), {
    response: { 200: HealthResponseSchema },
    detail: {
      hide: true,
      summary: "Check process liveness",
      tags: [OPENAPI_TAGS.overview.name],
      operationId: "getHealth",
    },
  })

  app.get(
    "/ready",
    async ({ set }) => {
      if (options.isStopping?.()) {
        set.status = 503
        return {
          status: "unready" as const,
          storage: { reachable: false, schemaValid: false },
          reason: "Server is shutting down.",
        }
      }
      const readiness = await host.checkReadiness()
      if (readiness.status === "unready") set.status = 503
      return readiness
    },
    {
      response: { 200: ReadinessResponseSchema, 503: ReadinessResponseSchema },
      detail: {
        hide: true,
        summary: "Check runtime readiness",
        tags: [OPENAPI_TAGS.overview.name],
        operationId: "getReadiness",
      },
    }
  )

  return app.get(
    "/api/status",
    async () => {
      const { status, maintenance, events } = await host.getOntologyOperationalStatus()

      return {
        status,
        objectTypes: host.definitions.ontology.listObjectTypes().length,
        maintenance: { ...maintenance, passes: [...maintenance.passes] },
        events,
      }
    },
    {
      response: { 200: StatusResponseSchema },
      detail: {
        summary: "Get runtime status",
        tags: [OPENAPI_TAGS.overview.name],
        operationId: "getStatus",
      },
    }
  )
}
