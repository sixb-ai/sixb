import {
  assertAuthorized,
  canViewProjection,
  canViewProjectionRun,
  isRuntimeAllowed,
} from "../authorization"
import { resolveRuntimeAuthorizationForProject } from "../execution/authorization"
import { cancelProjectionRun } from "../runs/cancel"
import type { SixbRuntimeContext } from "../runtime/types"
import type {
  ListLatestProjectionRunsResult,
  ListProjectionRunsInput,
  ListProjectionRunSpansInput,
  ListProjectionRunsResult,
  ProjectionRunRecord,
} from "../storage/projection-runs"
import type { CancelRunResult } from "../storage/run-claim"
import type { RunSpan } from "../storage/run-listing"
import type { ProjectionDefinitionCatalog } from "./registry"
import type { ProjectionRunDispatchPort } from "./run-dispatch"
import { retryProjectionRun } from "./run-retry"
import type {
  LinkProjectionDefinition,
  ObjectProjectionDefinition,
  ProjectionDefinition,
  TelemetryProjectionDefinition,
} from "./types"

export interface ProjectionRunsRuntime {
  getById(runId: string): Promise<ProjectionRunRecord | null>
  list(
    input?: Omit<ListProjectionRunsInput, "projectId" | "objectTypeIds">
  ): Promise<ListProjectionRunsResult>
  /** When each of the same runs ran and how it ended, the newest first. */
  listSpans(
    input?: Omit<ListProjectionRunSpansInput, "projectId" | "objectTypeIds">
  ): Promise<readonly RunSpan[]>
  listLatest(projectionIds: readonly string[]): Promise<ListLatestProjectionRunsResult>
  /**
   * Ends a run that is queued or running, for those who manage the project's sources: a projection
   * runs by itself. What the run saved so far stays, and the projection's next run brings the rest.
   * One that just saved the last of it is left to finish, and answers `saving`. Null for a run the
   * caller may not see.
   */
  cancel(runId: string): Promise<CancelRunResult<ProjectionRunRecord> | null>
  /**
   * Applies the dataset version of the projection's latest run once more, when that run failed or
   * was cancelled: a dataset that does not change brings no other. It takes the grant `cancel`
   * does, and answers with the new run. Throws `ProjectionRunRetryError` for any other run, and
   * answers null for one the caller may not see.
   */
  retry(runId: string): Promise<ProjectionRunRecord | null>
  /** Whether the caller may cancel the runs they see, and retry them. */
  canCancel(): boolean
}

export interface ProjectionsRuntime {
  list(): readonly ProjectionDefinition[]
  listObjects(): readonly ObjectProjectionDefinition[]
  listLinks(): readonly LinkProjectionDefinition[]
  listTelemetry(): readonly TelemetryProjectionDefinition[]
  getById(projectionId: string): ProjectionDefinition | null
  readonly runs: ProjectionRunsRuntime
}

export function createProjectionsRuntime(
  runtime: SixbRuntimeContext,
  source: ProjectionDefinitionCatalog,
  dispatcher: ProjectionRunDispatchPort
): ProjectionsRuntime {
  const authority = resolveRuntimeAuthorizationForProject(runtime)
  const listVisible = <TProjection extends ProjectionDefinition>(
    list: () => readonly TProjection[]
  ): readonly TProjection[] => {
    switch (authority.type) {
      case "denied":
      case "delegated":
        return []
      case "principal":
        return list().filter((projection) => canViewProjection(authority.context, projection))
      case "unrestricted":
        return [...list()]
    }
  }
  const visible = (projection: ProjectionDefinition) => {
    switch (authority.type) {
      case "denied":
      case "delegated":
        return false
      case "principal":
        return canViewProjection(authority.context, projection)
      case "unrestricted":
        return true
    }
  }
  /** The object types whose runs a listing shows, every one when unrestricted. */
  const viewableObjectTypeIds = () =>
    authority.type === "principal" ? [...authority.context.grants["view:object"]] : undefined
  const visibleIds = (projectionIds: readonly string[]) =>
    projectionIds.filter((projectionId) => {
      const projection = source.getById(projectionId)
      return projection !== null && visible(projection)
    })

  const getRun = async (runId: string) => {
    if (authority.type === "denied" || authority.type === "delegated") return null
    const run =
      (await runtime.storage.projectionRuns?.getById({
        projectId: runtime.projectId,
        id: runId,
      })) ?? null
    if (!run) return null
    return authority.type === "unrestricted" || canViewProjectionRun(authority.context, run.target)
      ? run
      : null
  }

  return {
    list: () => listVisible(() => source.list()),
    listObjects: () => listVisible(() => source.listObjects()),
    listLinks: () => listVisible(() => source.listLinks()),
    listTelemetry: () => listVisible(() => source.listTelemetry()),
    getById: (projectionId) => {
      switch (authority.type) {
        case "denied":
        case "delegated":
          return null
        case "principal":
        case "unrestricted":
          break
      }
      const projection = source.getById(projectionId)
      return projection && visible(projection) ? projection : null
    },
    runs: {
      getById: getRun,
      cancel: async (runId) => {
        const run = await getRun(runId)
        if (!run) return null

        assertAuthorized(runtime, { kind: "source.manage" })
        return cancelProjectionRun(runtime, run)
      },
      retry: async (runId) => {
        const runs = runtime.storage.projectionRuns
        const run = await getRun(runId)
        if (!run || !runs) return null

        assertAuthorized(runtime, { kind: "source.manage" })
        return retryProjectionRun({ runs, projections: source, dispatcher, run })
      },
      canCancel: () => isRuntimeAllowed(runtime, { kind: "source.manage" }),
      list: (input = {}) => {
        switch (authority.type) {
          case "denied":
          case "delegated":
            return Promise.resolve({ runs: [], hasMore: false, total: 0 })
          case "principal":
          case "unrestricted":
            break
        }
        const storage = runtime.storage.projectionRuns
        if (!storage) return Promise.resolve({ runs: [], hasMore: false, total: 0 })
        return storage.list({
          ...input,
          objectTypeIds: viewableObjectTypeIds(),
          projectId: runtime.projectId,
        })
      },
      listSpans: async (input = {}) => {
        if (authority.type === "denied" || authority.type === "delegated") return []
        const spans = await runtime.storage.projectionRuns?.listSpans({
          ...input,
          objectTypeIds: viewableObjectTypeIds(),
          projectId: runtime.projectId,
        })
        return spans ?? []
      },
      listLatest: (projectionIds) => {
        switch (authority.type) {
          case "denied":
          case "delegated":
            return Promise.resolve({ runs: [] })
          case "principal":
          case "unrestricted":
            break
        }
        const storage = runtime.storage.projectionRuns
        if (!storage || projectionIds.length === 0) return Promise.resolve({ runs: [] })
        const ids = visibleIds(projectionIds)
        return ids.length === 0
          ? Promise.resolve({ runs: [] })
          : storage.listLatestByProjectionIds({ projectId: runtime.projectId, projectionIds: ids })
      },
    },
  }
}
