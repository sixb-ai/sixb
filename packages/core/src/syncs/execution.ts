import { assertAuthorized, isRuntimeAllowed } from "../authorization"
import type { ExecutionContext } from "../execution"
import { resolveRuntimeAuthorizationForProject } from "../execution/authorization"
import { cancelSyncRun } from "../runs/cancel"
import type { SixbRuntimeContext } from "../runtime/types"
import type { CancelRunResult } from "../storage/run-claim"
import type { RunSpan } from "../storage/run-listing"
import type {
  ListLatestSyncRunsResult,
  ListSyncRunsInput,
  ListSyncRunSpansInput,
  ListSyncRunsResult,
  SyncRunRecord,
} from "../storage/sync-runs"
import { createSyncAccountsRuntime, type SyncAccountsRuntime } from "./accounts"
import { type SyncConnections, visibleSyncConnectionIds } from "./connections"
import { SyncValidationError } from "./errors"
import { requestSyncRun, type RequestSyncRunInput, type SyncRunRequestResults } from "./request"
import type { SyncDefinition } from "./types"

/**
 * The runs of the syncs you may run. On a sync of an OAuth connector, only the runs of the
 * connections you may run as well: the project's and your own, or everyone's with `can.manage` on
 * the connector.
 */
export interface SyncRunsRuntime {
  getById(runId: string): Promise<SyncRunRecord | null>
  list(
    input?: Omit<ListSyncRunsInput, "projectId" | "syncIds" | "visibleConnectionIds">
  ): Promise<ListSyncRunsResult>
  /** When each of the same runs ran and how it ended, the newest first. */
  listSpans(
    input?: Omit<ListSyncRunSpansInput, "projectId" | "syncIds" | "visibleConnectionIds">
  ): Promise<readonly RunSpan[]>
  listLatest(syncIds: readonly string[]): Promise<ListLatestSyncRunsResult>
  /**
   * Ends a run that is queued or running, with the grant that starts one. None of its rows reach the
   * dataset: a run already saving them is left to finish, and answers `saving`. Null for a run the
   * caller may not see.
   */
  cancel(runId: string): Promise<CancelRunResult<SyncRunRecord> | null>
}

export interface SyncsRuntime {
  list(): readonly SyncDefinition[]
  getById(syncId: string): SyncDefinition | null
  /** Queue a run, or on a sync of an OAuth connector one run per connection the caller may run. */
  request(input: RequestSyncRunInput): Promise<SyncRunRequestResults>
  readonly runs: SyncRunsRuntime
  /** Where each connected account stands, on a sync of an OAuth connector. */
  readonly accounts: SyncAccountsRuntime
}

export function createSyncsRuntime(
  runtime: SixbRuntimeContext,
  execution: ExecutionContext,
  source: Pick<SyncsRuntime, "list" | "getById">,
  connections?: SyncConnections
): SyncsRuntime {
  const authority = resolveRuntimeAuthorizationForProject(runtime)
  const allowed = (syncId: string) => isRuntimeAllowed(runtime, { kind: "sync.run", syncId })
  const visibleIds = () =>
    source
      .list()
      .filter((sync) => allowed(sync.id))
      .map((sync) => sync.id)
  const historyFilterIds = () =>
    authority.type === "unrestricted"
      ? undefined
      : authority.type === "principal"
        ? visibleIds()
        : []

  const getById = (syncId: string) => {
    if (authority.type === "denied" || authority.type === "delegated") return null
    const sync = source.getById(syncId)
    return sync && allowed(syncId) ? sync : null
  }

  const visibleConnectionIds = (syncs: readonly (SyncDefinition | null)[]) =>
    visibleSyncConnectionIds(runtime, execution, syncs, connections)

  /** What a listing of runs may show the caller, or null when it may show none. */
  const historyScope = async (syncId: string | undefined) => {
    if (authority.type === "denied" || authority.type === "delegated") return null

    const syncs =
      syncId === undefined ? source.list().filter((sync) => allowed(sync.id)) : [getById(syncId)]
    const visible = await visibleConnectionIds(syncs)
    return {
      projectId: runtime.projectId,
      syncIds: historyFilterIds(),
      ...(visible === undefined ? {} : { visibleConnectionIds: visible }),
    }
  }

  const getRun = async (runId: string) => {
    if (authority.type === "denied" || authority.type === "delegated") return null
    const run =
      (await runtime.storage.syncRuns?.getById({ projectId: runtime.projectId, id: runId })) ?? null
    if (!run || !allowed(run.syncId)) return null

    const visible = await visibleConnectionIds([source.getById(run.syncId)])
    const hidden = run.connectionId !== undefined && visible?.includes(run.connectionId) === false
    return hidden ? null : run
  }

  return {
    list: () =>
      authority.type === "denied" || authority.type === "delegated"
        ? []
        : source.list().filter((sync) => allowed(sync.id)),
    getById,
    accounts: createSyncAccountsRuntime({
      runtime,
      execution,
      syncs: () => source.list(),
      runnable: getById,
      ...(connections === undefined ? {} : { connections }),
    }),
    request: async (input) => {
      assertAuthorized(runtime, { kind: "sync.run", syncId: input.syncId })
      const sync = source.getById(input.syncId)
      if (!sync) throw new SyncValidationError(`[Sixb] Unknown sync '${input.syncId}'`)
      const { syncId: _syncId, ...options } = input
      return requestSyncRun(runtime, execution, sync, options, connections)
    },
    runs: {
      getById: getRun,
      cancel: async (runId) => {
        const run = await getRun(runId)
        if (!run) return null

        assertAuthorized(runtime, { kind: "sync.run", syncId: run.syncId })
        return cancelSyncRun(runtime, run)
      },
      list: async (input = {}) => {
        const storage = runtime.storage.syncRuns
        const scope = storage && (await historyScope(input.syncId))
        return scope ? storage.list({ ...input, ...scope }) : { runs: [], hasMore: false, total: 0 }
      },
      listSpans: async (input = {}) => {
        const storage = runtime.storage.syncRuns
        const scope = storage && (await historyScope(input.syncId))
        return scope ? storage.listSpans({ ...input, ...scope }) : []
      },
      listLatest: async (syncIds) => {
        if (authority.type === "denied" || authority.type === "delegated") return { runs: [] }
        const storage = runtime.storage.syncRuns
        const allowedIds = syncIds.filter(allowed)
        if (!storage || allowedIds.length === 0) return { runs: [] }

        const visible = await visibleConnectionIds(
          allowedIds.map((syncId) => source.getById(syncId))
        )
        return storage.listLatestBySyncIds({
          projectId: runtime.projectId,
          syncIds: allowedIds,
          ...(visible === undefined ? {} : { visibleConnectionIds: visible }),
        })
      },
    },
  }
}
