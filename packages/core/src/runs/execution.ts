import type { ActionsRuntime } from "../actions/execution"
import { isRuntimeAllowed } from "../authorization"
import { isOAuthConnectorDefinition } from "../connectors"
import type { PipelinesRuntime } from "../pipelines/execution"
import type { ProjectionsRuntime } from "../projections/execution"
import type { SixbRuntimeContext } from "../runtime/types"
import { type RunSpan, runSpanTimes } from "../storage/run-listing"
import type { SyncConnections } from "../syncs/connections"
import type { SyncsRuntime } from "../syncs/execution"
import { webhookDefinitionId } from "../webhooks/registry"
import type { WorkflowsRuntime } from "../workflows/execution"
import { type DefinitionRunDay, summarizeRunDay, usualDuration } from "./day"

/** What the project defines whose runs are kept. The agent's have a history of their own. */
export type RunKind = "sync" | "pipeline" | "projection" | "workflow" | "action" | "webhook"

/** A run that has not ended. */
export interface ActiveRun {
  readonly kind: RunKind
  readonly id: string
  /** What runs. A webhook is named with its connector: `github/push`. */
  readonly definitionId: string
  readonly status: "queued" | "running" | "waiting"
  /** When it was queued, until it starts. */
  readonly startedAt: Date
  /** How many rows a projection has read. */
  readonly rowsRead?: number
  /** The step a pipeline or a workflow is at, from 1. `total` is absent once a deploy removed it. */
  readonly step?: { readonly number: number; readonly total?: number }
  /** Whether the caller may cancel it. A webhook's delivery runs to its end. */
  readonly canCancel: boolean
}

export interface ActiveRuns {
  /** Running first, then queued, then waiting, each the newest first. */
  readonly runs: readonly ActiveRun[]
  /** How many there are, those past the first hundred of a kind and a status included. */
  readonly total: number
}

export interface RunDay {
  readonly from: Date
  readonly to: Date
  /** The definitions that ran, by id. */
  readonly definitions: readonly DefinitionRunDay[]
}

/** What runs now, and how the last day went. Only the runs the caller may read. */
export interface RunsRuntime {
  active(): Promise<ActiveRuns>
  /**
   * The last 24 hours of one kind: the runs that started in them, and those still going. A run that
   * started earlier and ended since is left out.
   */
  day(kind: RunKind): Promise<RunDay>
}

const DAY_MS = 24 * 60 * 60_000
/** Of each kind and status, so that what waits never hides what runs. */
const ACTIVE_LISTED = 100
const ACTIVE_ORDER = ["running", "queued", "waiting"] as const
/** How many earlier runs say how long one usually takes, when its day holds too few. */
const EARLIER_RUNS = 5

interface WebhookReference {
  readonly connectorId: string
  readonly webhookId: string
}

interface SpanFilter {
  readonly statuses?: readonly ("queued" | "running" | "succeeded")[]
  readonly startedAfter?: Date
  readonly startedBefore?: Date
  readonly limit?: number
}

/** The runs of one kind, read with its own grants. */
interface RunReader {
  /** What the caller may see of this kind: a run of a removed definition has no row to be on. */
  definitionIds(): readonly string[]
  spans(filter: SpanFilter, definitionId?: string): Promise<readonly RunSpan[]>
  /** Those that wait, on the one kind whose runs do. */
  waiting?(filter: Omit<SpanFilter, "statuses">): Promise<readonly RunSpan[]>
  /** The accounts these definitions read now, on the one kind that runs once for each. */
  accountsRead?(definitionIds: ReadonlySet<string>): Promise<ReadonlySet<string>>
}

export function createRunsRuntime(
  runtime: SixbRuntimeContext,
  sources: {
    readonly actions: ActionsRuntime
    readonly pipelines: PipelinesRuntime
    readonly projections: ProjectionsRuntime
    readonly syncs: SyncsRuntime
    readonly syncConnections: SyncConnections
    readonly workflows: WorkflowsRuntime
    readonly webhooks: () => readonly WebhookReference[]
  }
): RunsRuntime {
  const { actions, pipelines, projections, syncs, workflows } = sources
  const webhooks = () =>
    sources
      .webhooks()
      .filter(({ connectorId }) =>
        isRuntimeAllowed(runtime, { kind: "connector.manage", connectorId })
      )

  const readers: Record<RunKind, RunReader> = {
    sync: {
      definitionIds: () => idsOf(syncs.list()),
      spans: (filter, syncId) => syncs.runs.listSpans({ ...filter, syncId }),
      accountsRead: async (syncIds) => {
        const connectors = new Set(
          syncs
            .list()
            .filter((sync) => syncIds.has(sync.id))
            .map((sync) => sync.connector)
            .filter(isOAuthConnectorDefinition)
        )
        const accounts = await Promise.all(
          [...connectors].map((connector) => sources.syncConnections.list(connector))
        )
        return new Set(idsOf(accounts.flat()))
      },
    },
    pipeline: {
      definitionIds: () => idsOf(pipelines.list()),
      spans: (filter, pipelineId) => pipelines.runs.listSpans({ ...filter, pipelineId }),
    },
    projection: {
      definitionIds: () => idsOf(projections.list()),
      spans: async (filter, projectionId) => {
        const spans = await projections.runs.listSpans({ ...filter, projectionId })
        // The run that superseded it is the one that matters.
        return spans.filter((span) => span.status !== "superseded")
      },
    },
    workflow: {
      definitionIds: () => idsOf(workflows.list()),
      spans: (filter, workflowId) => workflows.runs.listSpans({ ...filter, workflowId }),
      waiting: (filter) => workflows.runs.listSpans({ ...filter, statuses: ["waiting"] }),
    },
    action: {
      definitionIds: () => idsOf(actions.list()),
      // An action's run is recorded once it ends: none is ever queued or running.
      spans: async ({ statuses, ...filter }, actionId) =>
        statuses === undefined || statuses.includes("succeeded")
          ? actions.runs.listSpans({
              ...filter,
              actionId,
              ...(statuses === undefined ? {} : { statuses: ["succeeded"] }),
            })
          : [],
    },
    webhook: {
      definitionIds: () => webhooks().map(webhookDefinitionId),
      spans: async ({ statuses, ...filter }, definitionId) => {
        const spans = await Promise.all(
          webhooks()
            .filter(
              (webhook) =>
                definitionId === undefined || webhookDefinitionId(webhook) === definitionId
            )
            .map(({ connectorId, webhookId }) =>
              runtime.storage.webhookRuns?.listSpans({
                ...filter,
                projectId: runtime.projectId,
                connectorId,
                webhookId,
                // A delivery runs as it arrives: none is ever queued.
                ...(statuses === undefined
                  ? {}
                  : { statuses: statuses.filter((status) => status !== "queued") }),
              })
            )
        )
        return spans.flatMap((ofOne) => ofOne ?? [])
      },
    },
  }

  // Syncs, pipelines and workflows list the runs of what the caller may run, and that is what
  // cancelling one takes.
  const activeSyncs = async (): Promise<ActiveRuns> => {
    const page = await listByStatus(["running", "queued"], (filter) => syncs.runs.list(filter))
    return {
      total: page.total,
      runs: page.runs.map((run) => ({
        kind: "sync",
        id: run.id,
        definitionId: run.syncId,
        ...activeTimes(run),
        canCancel: true,
      })),
    }
  }

  const activePipelines = async (): Promise<ActiveRuns> => {
    const page = await listByStatus(["running", "queued"], (filter) => pipelines.runs.list(filter))
    return {
      total: page.total,
      runs: await Promise.all(
        page.runs.map(async (run): Promise<ActiveRun> => {
          // A retried step has a row per attempt.
          const steps = run.startedAt ? await pipelines.runs.listSteps(run.id) : null
          const reached = new Set(steps?.steps.map((step) => step.stepId)).size
          const all = pipelines.getById(run.pipelineId)?.graph.nodes.length
          return {
            kind: "pipeline",
            id: run.id,
            definitionId: run.pipelineId,
            ...activeTimes(run),
            ...(reached === 0 ? {} : { step: stepOf(reached, all) }),
            canCancel: true,
          }
        })
      ),
    }
  }

  const activeProjections = async (): Promise<ActiveRuns> => {
    const page = await listByStatus(["running", "queued"], (filter) =>
      projections.runs.list(filter)
    )
    return {
      total: page.total,
      runs: page.runs.map((run) => ({
        kind: "projection",
        id: run.id,
        definitionId: run.identity.projectionId,
        ...activeTimes(run),
        // One that applies only what changed since the last version reads changes, not rows.
        rowsRead: run.progress.sourceChangesRead ?? run.progress.sourceRowsRead,
        canCancel: projections.runs.canCancel(),
      })),
    }
  }

  const activeWorkflows = async (): Promise<ActiveRuns> => {
    const page = await listByStatus(ACTIVE_ORDER, (filter) => workflows.runs.list(filter))
    return {
      total: page.total,
      runs: page.runs.map((run) => ({
        kind: "workflow",
        id: run.id,
        definitionId: run.workflowId,
        ...activeTimes(run),
        ...(run.currentNodeIndex === undefined
          ? {}
          : {
              step: stepOf(
                run.currentNodeIndex + 1,
                workflows.getById(run.workflowId)?.nodes.length
              ),
            }),
        canCancel: true,
      })),
    }
  }

  const activeWebhooks = async (): Promise<ActiveRuns> => {
    const connectorIds = [...new Set(webhooks().map(({ connectorId }) => connectorId))]
    const pages = await Promise.all(
      connectorIds.map((connectorId) =>
        runtime.storage.webhookRuns?.list({
          projectId: runtime.projectId,
          connectorId,
          statuses: ["running"],
          limit: ACTIVE_LISTED,
        })
      )
    )
    return {
      total: pages.reduce((sum, page) => sum + (page?.total ?? 0), 0),
      runs: pages.flatMap((page) =>
        (page?.runs ?? []).map((run) => ({
          kind: "webhook" as const,
          id: run.id,
          definitionId: webhookDefinitionId(run),
          ...activeTimes(run),
          canCancel: false,
        }))
      ),
    }
  }

  return {
    active: async () => {
      const pages = await Promise.all([
        activeSyncs(),
        activePipelines(),
        activeProjections(),
        activeWorkflows(),
        activeWebhooks(),
      ])
      const runs = pages
        .flatMap((page) => page.runs)
        .sort(
          (a, b) =>
            ACTIVE_ORDER.indexOf(a.status) - ACTIVE_ORDER.indexOf(b.status) ||
            b.startedAt.getTime() - a.startedAt.getTime()
        )
      return { runs, total: pages.reduce((sum, page) => sum + page.total, 0) }
    },

    day: async (kind) => {
      const to = new Date()
      const from = new Date(to.getTime() - DAY_MS)
      const reader = readers[kind]
      const known = new Set(reader.definitionIds())
      if (known.size === 0) return { from, to, definitions: [] }

      const before = { startedBefore: new Date(from.getTime() - 1) }
      const spans = (
        await Promise.all([
          reader.spans({ startedAfter: from }),
          reader.spans({ ...before, statuses: ["queued", "running"] }),
          reader.waiting?.(before) ?? [],
        ])
      )
        .flat()
        .filter((span) => known.has(span.definitionId))

      const failedOnAccounts = spans.filter(
        (span) => span.status === "failed" && span.connectionId !== undefined
      )
      const accountsRead =
        failedOnAccounts.length === 0
          ? undefined
          : await reader.accountsRead?.(new Set(failedOnAccounts.map((span) => span.definitionId)))

      return {
        from,
        to,
        definitions: await Promise.all(
          summarizeRunDay(spans, accountsRead).map(async (definition) => {
            const isActive = definition.marks.some((mark) => mark.status === "running")
            if (definition.usualMs !== undefined || !isActive) return definition

            // Only what runs is compared with its usual time, and a daily sync has one run a day.
            const usualMs = usualDuration(
              await reader.spans(
                { statuses: ["succeeded"], limit: EARLIER_RUNS },
                definition.definitionId
              )
            )
            return usualMs === undefined ? definition : { ...definition, usualMs }
          })
        ),
      }
    },
  }
}

/**
 * The runs of each of these statuses, `running` given first and read last: a run that starts in
 * between is found twice and counted once, rather than missed.
 */
async function listByStatus<
  TStatus extends ActiveRun["status"],
  TRun extends { readonly id: string },
>(
  statuses: readonly TStatus[],
  list: (filter: {
    readonly statuses: readonly TStatus[]
    readonly limit: number
  }) => Promise<{ readonly runs: readonly TRun[]; readonly total: number }>
): Promise<{ readonly runs: readonly TRun[]; readonly total: number }> {
  const runs = new Map<string, TRun>()
  let total = 0

  for (const status of [...statuses].reverse()) {
    const page = await list({ statuses: [status], limit: ACTIVE_LISTED })
    total += page.total

    for (const run of page.runs) {
      if (runs.has(run.id)) total -= 1
      runs.set(run.id, run)
    }
  }
  return { runs: [...runs.values()], total }
}

function idsOf(definitions: readonly { readonly id: string }[]): readonly string[] {
  return definitions.map((definition) => definition.id)
}

/** The definition may have lost steps since the run started: it is never at step 4 of 3. */
function stepOf(number: number, total: number | undefined): ActiveRun["step"] {
  return total === undefined || total < number ? { number } : { number, total }
}

/** The status and start of a run listed as active, which may have ended while it was read. */
function activeTimes(
  run: Parameters<typeof runSpanTimes>[0]
): Pick<ActiveRun, "status" | "startedAt"> {
  const { status, startedAt } = runSpanTimes(run)
  return { status: status === "queued" || status === "waiting" ? status : "running", startedAt }
}
