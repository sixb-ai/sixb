import { assertAuthorized, canViewPipelineRun, isRuntimeAllowed } from "../authorization"
import type { ExecutionContext } from "../execution"
import { resolveRuntimeAuthorizationForProject } from "../execution/authorization"
import { cancelPipelineRun } from "../runs/cancel"
import type { SixbRuntimeContext } from "../runtime/types"
import type {
  ListLatestPipelineRunsResult,
  ListPipelineRunsInput,
  ListPipelineRunSpansInput,
  ListPipelineRunsResult,
  ListPipelineStepRunsInput,
  ListPipelineStepRunsResult,
  PipelineRunRecord,
} from "../storage/pipeline-runs"
import type { CancelRunResult } from "../storage/run-claim"
import type { RunSpan } from "../storage/run-listing"
import { PipelineError } from "./errors"
import {
  type PipelineRunRequestResult,
  requestPipelineRun,
  type RequestPipelineRunInput,
} from "./request"
import type { PipelineDefinition } from "./types"

export interface PipelineRunsRuntime {
  getById(runId: string): Promise<PipelineRunRecord | null>
  list(
    input?: Omit<ListPipelineRunsInput, "projectId" | "pipelineIds">
  ): Promise<ListPipelineRunsResult>
  /** When each of the same runs ran and how it ended, the newest first. */
  listSpans(
    input?: Omit<ListPipelineRunSpansInput, "projectId" | "pipelineIds">
  ): Promise<readonly RunSpan[]>
  listLatest(pipelineIds: readonly string[]): Promise<ListLatestPipelineRunsResult>
  listSteps(
    runId: string,
    input?: Omit<ListPipelineStepRunsInput, "projectId" | "pipelineRunId">
  ): Promise<ListPipelineStepRunsResult | null>
  /**
   * Ends a run that is queued or running, with the grant that starts one. The steps it finished
   * keep their versions; the one it is at writes none. A run whose step is already saving its rows
   * is left to finish it, and answers `saving`. Null for a run the caller may not see.
   */
  cancel(runId: string): Promise<CancelRunResult<PipelineRunRecord> | null>
}

export interface PipelinesRuntime {
  list(): readonly PipelineDefinition[]
  getById(pipelineId: string): PipelineDefinition | null
  request(input: RequestPipelineRunInput): Promise<PipelineRunRequestResult>
  readonly runs: PipelineRunsRuntime
}

export function createPipelinesRuntime(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext,
  source: Pick<PipelinesRuntime, "list" | "getById">
): PipelinesRuntime {
  const authority = resolveRuntimeAuthorizationForProject(runtime)
  const allowed = (pipelineId: string) =>
    isRuntimeAllowed(runtime, { kind: "pipeline.run", pipelineId })
  const visibleIds = () =>
    source
      .list()
      .filter((pipeline) => allowed(pipeline.id))
      .map((pipeline) => pipeline.id)
  const historyFilterIds = () =>
    authority.type === "unrestricted"
      ? undefined
      : authority.type === "principal"
        ? visibleIds()
        : []

  const getRun = async (runId: string) => {
    if (authority.type === "denied" || authority.type === "delegated") return null
    const run =
      (await runtime.storage.pipelineRuns?.getById({
        projectId: runtime.projectId,
        id: runId,
      })) ?? null
    if (!run) return null
    return authority.type === "unrestricted" || canViewPipelineRun(authority.context, run)
      ? run
      : null
  }

  return {
    list: () =>
      authority.type === "denied" || authority.type === "delegated"
        ? []
        : source.list().filter((pipeline) => allowed(pipeline.id)),
    getById: (pipelineId) => {
      if (authority.type === "denied" || authority.type === "delegated") return null
      const pipeline = source.getById(pipelineId)
      return pipeline && allowed(pipelineId) ? pipeline : null
    },
    request: async (input) => {
      assertAuthorized(runtime, { kind: "pipeline.run", pipelineId: input.pipelineId })
      const pipeline = source.getById(input.pipelineId)
      if (!pipeline) throw new PipelineError(`[Sixb] Unknown pipeline '${input.pipelineId}'`)
      return requestPipelineRun(runtime, execution, pipeline, input)
    },
    runs: {
      getById: getRun,
      cancel: async (runId) => {
        const run = await getRun(runId)
        if (!run) return null

        assertAuthorized(runtime, { kind: "pipeline.run", pipelineId: run.pipelineId })
        return cancelPipelineRun(runtime, run, source.getById(run.pipelineId))
      },
      list: (input = {}) => {
        if (authority.type === "denied" || authority.type === "delegated") {
          return Promise.resolve({ runs: [], hasMore: false, total: 0 })
        }
        const storage = runtime.storage.pipelineRuns
        if (!storage) return Promise.resolve({ runs: [], hasMore: false, total: 0 })
        return storage.list({
          ...input,
          pipelineIds: historyFilterIds(),
          projectId: runtime.projectId,
        })
      },
      listSpans: async (input = {}) => {
        if (authority.type === "denied" || authority.type === "delegated") return []
        const spans = await runtime.storage.pipelineRuns?.listSpans({
          ...input,
          pipelineIds: historyFilterIds(),
          projectId: runtime.projectId,
        })
        return spans ?? []
      },
      listLatest: (pipelineIds) => {
        if (authority.type === "denied" || authority.type === "delegated") {
          return Promise.resolve({ runs: [] })
        }
        const storage = runtime.storage.pipelineRuns
        if (!storage || pipelineIds.length === 0) return Promise.resolve({ runs: [] })
        const allowedIds = pipelineIds.filter(allowed)
        return allowedIds.length === 0
          ? Promise.resolve({ runs: [] })
          : storage.listLatestByPipelineIds({
              projectId: runtime.projectId,
              pipelineIds: allowedIds,
            })
      },
      listSteps: async (runId, input = {}) => {
        const storage = runtime.storage.pipelineRuns
        if (!storage || !(await getRun(runId))) return null
        return storage.listSteps({
          ...input,
          pipelineRunId: runId,
          projectId: runtime.projectId,
        })
      },
    },
  }
}
