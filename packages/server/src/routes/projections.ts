import type {
  LinkProjectionDefinition,
  ObjectProjectionDefinition,
  ProjectionDefinition,
  SixbHostView,
  SourceEditConflictResolution,
  TelemetryProjectionDefinition,
} from "@sixb/core"
import { ProjectionRunRetryError, ProjectionValidationError } from "@sixb/core"
import type { ProjectionRunRecord } from "@sixb/core/storage"
import type { Elysia } from "elysia"
import { requireRequestSixb } from "../auth/scope"
import { SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT } from "../openapi/security"
import { OPENAPI_TAGS } from "../openapi/tags"
import { ErrorResponseSchema } from "../schemas/common"
import {
  ProjectionListResponseSchema,
  ProjectionParamsSchema,
  ProjectionResponseSchema,
  ProjectionRunListResponseSchema,
  ProjectionRunParamsSchema,
  ProjectionRunSchema,
  ProjectionRunsQuerySchema,
} from "../schemas/projections"
import { cancelRunResponse } from "../utils/cancel-run"
import {
  handleRouteError,
  parseDate,
  parseOptionalInt,
  toIsoString,
  unconfiguredStorageResponse,
} from "../utils/http"

function serializeProjectionRun(run: ProjectionRunRecord) {
  return ProjectionRunSchema.parse({
    id: run.id,
    projectId: run.projectId,
    executionId: run.executionId,
    identity: run.identity,
    target: run.target,
    status: run.status,
    attempt: run.attempt,
    progress: run.progress,
    queuedAt: toIsoString(run.queuedAt),
    startedAt: run.startedAt ? toIsoString(run.startedAt) : undefined,
    finishedAt: run.finishedAt ? toIsoString(run.finishedAt) : undefined,
    error: run.error,
  })
}

type SerializedProjectionRun = ReturnType<typeof serializeProjectionRun>
interface ViewableProjectionCatalog {
  readonly objectProjections: readonly ObjectProjectionDefinition[]
  readonly linkProjections: readonly LinkProjectionDefinition[]
  readonly telemetryProjections: readonly TelemetryProjectionDefinition[]
}

async function getLatestProjectionRuns(
  sixb: ReturnType<typeof requireRequestSixb>,
  projectionIds: readonly string[]
): Promise<Map<string, SerializedProjectionRun>> {
  if (projectionIds.length === 0) {
    return new Map()
  }

  const result = await sixb.projections.runs.listLatest(projectionIds)
  return new Map(result.runs.map((run) => [run.identity.projectionId, serializeProjectionRun(run)]))
}

function listViewableProjections(
  sixb: ReturnType<typeof requireRequestSixb>
): ViewableProjectionCatalog {
  return {
    objectProjections: sixb.projections.listObjects(),
    linkProjections: sixb.projections.listLinks(),
    telemetryProjections: sixb.projections.listTelemetry(),
  }
}

function projectionCatalogIds(catalog: ViewableProjectionCatalog): string[] {
  return [
    ...catalog.objectProjections,
    ...catalog.linkProjections,
    ...catalog.telemetryProjections,
  ].map((projection) => projection.id)
}

type SerializedProjection<TProjection extends ProjectionDefinition> =
  TProjection extends ObjectProjectionDefinition
    ? Omit<TProjection, "conflictResolution"> & {
        folder: string | undefined
        conflictResolution: SourceEditConflictResolution
        latestRun: SerializedProjectionRun | null
      }
    : TProjection & { folder: string | undefined; latestRun: SerializedProjectionRun | null }

function serializeProjection<TProjection extends ProjectionDefinition>(
  projection: TProjection,
  latestRuns: ReadonlyMap<string, SerializedProjectionRun>,
  folders: ReadonlyMap<string, string> | undefined
): SerializedProjection<TProjection> {
  const latestRun = latestRuns.get(projection.id) ?? null
  const folder = folders?.get(projection.id)
  if (projection._tag === "ObjectProjectionDefinition") {
    return {
      ...projection,
      folder,
      conflictResolution: projection.conflictResolution ?? { strategy: "editsWin" },
      latestRun,
    } as SerializedProjection<TProjection>
  }
  return { ...projection, folder, latestRun } as SerializedProjection<TProjection>
}

function serializeProjectionCatalog(
  catalog: ViewableProjectionCatalog,
  latestRuns: ReadonlyMap<string, SerializedProjectionRun>,
  folders: ReadonlyMap<string, string> | undefined
) {
  return {
    objectProjections: catalog.objectProjections.map((projection) =>
      serializeProjection(projection, latestRuns, folders)
    ),
    linkProjections: catalog.linkProjections.map((projection) =>
      serializeProjection(projection, latestRuns, folders)
    ),
    telemetryProjections: catalog.telemetryProjections.map((projection) =>
      serializeProjection(projection, latestRuns, folders)
    ),
  }
}

export function registerProjectionRoutes(app: Elysia, host: SixbHostView) {
  return app
    .get(
      "/api/projections",
      async (context) => {
        const sixb = requireRequestSixb(context)
        const catalog = listViewableProjections(sixb)
        const latestRuns = await getLatestProjectionRuns(sixb, projectionCatalogIds(catalog))
        return serializeProjectionCatalog(catalog, latestRuns, host.definitions.folders.projections)
      },
      {
        response: { 200: ProjectionListResponseSchema },
        detail: {
          summary: "List all projection definitions",
          tags: [OPENAPI_TAGS.projections.name],
          operationId: "listProjections",
        },
      }
    )
    .get(
      "/api/projections/:projectionId",
      async (context) => {
        const { params, set } = context
        const sixb = requireRequestSixb(context)
        const found = sixb.projections.getById(params.projectionId)
        if (!found) {
          set.status = 404
          return { error: `Projection '${params.projectionId}' not found` }
        }

        const latestRuns = await getLatestProjectionRuns(sixb, [found.id])
        return serializeProjection(found, latestRuns, host.definitions.folders.projections)
      },
      {
        params: ProjectionParamsSchema,
        response: { 200: ProjectionResponseSchema, 404: ErrorResponseSchema },
        detail: {
          summary: "Get a projection definition by id",
          tags: [OPENAPI_TAGS.projections.name],
          operationId: "getProjection",
        },
      }
    )
    .get(
      "/api/projection-runs",
      async (context) => {
        const { query, set } = context
        const sixb = requireRequestSixb(context)
        try {
          const storage = host.storage.projectionRuns
          if (!storage) {
            return unconfiguredStorageResponse(set, "Projection run storage")
          }

          const parsed = ProjectionRunsQuerySchema.parse(query)
          const result = await sixb.projections.runs.list({
            projectionId: parsed.projectionId,
            projectionKind: parsed.projectionKind,
            datasetId: parsed.datasetId,
            datasetVersionId: parsed.datasetVersionId,
            statuses: parsed.status ? [parsed.status] : undefined,
            startedAfter: parseDate(parsed.startedAfter),
            startedBefore: parseDate(parsed.startedBefore),
            limit: parseOptionalInt(parsed.limit),
            offset: parseOptionalInt(parsed.offset),
            order: parsed.order,
          })

          return {
            runs: result.runs.map(serializeProjectionRun),
            hasMore: result.hasMore,
            total: result.total,
            canCancel: sixb.projections.runs.canCancel(),
          }
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        query: ProjectionRunsQuerySchema,
        response: {
          200: ProjectionRunListResponseSchema,
          400: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "List projection run history",
          tags: [OPENAPI_TAGS.projectionRuns.name],
          operationId: "listProjectionRuns",
        },
      }
    )
    .get(
      "/api/projection-runs/:runId",
      async (context) => {
        const { params, set } = context
        const sixb = requireRequestSixb(context)
        try {
          const storage = host.storage.projectionRuns
          if (!storage) {
            return unconfiguredStorageResponse(set, "Projection run storage")
          }

          const run = await sixb.projections.runs.getById(params.runId)
          if (!run) {
            set.status = 404
            return { error: "Projection run not found" }
          }

          return serializeProjectionRun(run)
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: ProjectionRunParamsSchema,
        response: {
          200: ProjectionRunSchema,
          400: ErrorResponseSchema,
          404: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Get a projection run by id",
          tags: [OPENAPI_TAGS.projectionRuns.name],
          operationId: "getProjectionRun",
        },
      }
    )
    .post(
      "/api/projection-runs/:runId/cancel",
      async (context) => {
        const { params, set } = context
        const sixb = requireRequestSixb(context)
        try {
          if (!host.storage.projectionRuns) {
            return unconfiguredStorageResponse(set, "Projection run storage")
          }

          const result = await sixb.projections.runs.cancel(params.runId)
          return cancelRunResponse(set, "Projection", result, serializeProjectionRun)
        } catch (error) {
          return handleRouteError(error, set)
        }
      },
      {
        params: ProjectionRunParamsSchema,
        response: {
          200: ProjectionRunSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Cancel a projection run",
          description:
            "Takes managing the project's source, since a projection runs by itself. What the run saved so far stays, and the projection's next run brings the rest. One that has saved it all answers 409.",
          tags: [OPENAPI_TAGS.projectionRuns.name],
          operationId: "cancelProjectionRun",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
    .post(
      "/api/projection-runs/:runId/retry",
      async (context) => {
        const { params, set } = context
        const sixb = requireRequestSixb(context)
        try {
          if (!host.storage.projectionRuns) {
            return unconfiguredStorageResponse(set, "Projection run storage")
          }

          const retried = await sixb.projections.runs.retry(params.runId)
          if (!retried) {
            set.status = 404
            return { error: "Projection run not found" }
          }

          set.status = 202
          return serializeProjectionRun(retried)
        } catch (error) {
          // The other says that the lake no longer holds the run's version.
          if (
            error instanceof ProjectionRunRetryError ||
            error instanceof ProjectionValidationError
          ) {
            set.status = 409
            return { error: error.message }
          }

          return handleRouteError(error, set)
        }
      },
      {
        params: ProjectionRunParamsSchema,
        response: {
          202: ProjectionRunSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          404: ErrorResponseSchema,
          409: ErrorResponseSchema,
          501: ErrorResponseSchema,
        },
        detail: {
          summary: "Retry a projection run that failed or was cancelled",
          description:
            "Applies the same dataset version once more, as a new run, which it answers with. Takes managing the project's source, as cancelling one does. Only the projection's latest run is retried: any other answers 409.",
          tags: [OPENAPI_TAGS.projectionRuns.name],
          operationId: "retryProjectionRun",
          security: SIXB_SESSION_MUTATION_SECURITY_REQUIREMENT,
        },
      }
    )
}
