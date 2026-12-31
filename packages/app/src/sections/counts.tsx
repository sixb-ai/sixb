import {
  listActionsOptions,
  listActiveRunsOptions,
  listConnectorsOptions,
  listDatasetsOptions,
  listObjectTypesOptions,
  listPipelinesOptions,
  listProjectionsOptions,
  listSchedulesOptions,
  listSyncsOptions,
  listWorkflowsOptions,
  objectCountOptions,
} from "@sixb/client/hooks"
import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import {
  connectorsAtFault,
  isFailing,
  isSyncAtFault,
  isSyncFailing,
} from "../pages/console/definitions/failing"
import { useDefinitionMessages } from "../pages/console/definitions/messages"
import { type RunDay, useRunDay } from "../pages/console/definitions/run-day"
import type { NavEntry, NavItem } from "../shell/nav-items"
import { useSections } from "./sections"

/** What the navigation says beside a page. */
interface PageCount {
  /** How many things the page holds. */
  readonly holds?: number
  /** How many of them fail. */
  readonly failing?: number
  readonly running?: number
}

/**
 * The Console's pages this person may open, as its navigation lists them: each with its count, and
 * a mark where something fails.
 */
export function useConsolePages(): readonly NavEntry[] {
  const pages = useSections().find((section) => section.id === "console")?.pages
  const counts = usePageCounts(pages !== undefined)
  if (!pages) return []

  const counted = (item: NavItem): NavItem => {
    const count = counts[item.href]
    const says = count && (count.holds !== undefined || count.failing || count.running)
    return says ? { ...item, badge: <CountBadge {...count} /> } : item
  }
  return pages.map((entry): NavEntry =>
    "group" in entry ? { ...entry, items: entry.items.map(counted) } : counted(entry)
  )
}

/** The page's count, or what the marks count on a page that holds nothing of its own. */
function CountBadge({ holds, failing = 0, running = 0 }: PageCount) {
  const numbers = new Intl.NumberFormat(useLocale())
  const messages = useDefinitionMessages()
  // In a sidebar of icons a red mark is all there is room for.
  const wideOnly = "group-data-[collapsible=icon]:hidden"
  const number = (count: number) => (
    <span aria-hidden={holds === undefined} className={cn("font-normal opacity-60", wideOnly)}>
      {numbers.format(count)}
    </span>
  )

  return (
    <span className="flex items-center gap-1.5">
      {running > 0 ? (
        <>
          <i aria-hidden className={cn(dotClass, "bg-blue-500 dark:bg-blue-400", wideOnly)} />
          <span className="sr-only">{messages.runningCount(running)}</span>
          {holds === undefined ? number(running) : null}
        </>
      ) : null}
      {failing > 0 ? (
        <>
          <i aria-hidden className={cn(dotClass, "bg-red-600 dark:bg-red-400")} />
          <span className="sr-only">{messages.failingCount(failing)}</span>
          {holds === undefined ? number(failing) : null}
        </>
      ) : null}
      {holds === undefined ? null : number(holds)}
    </span>
  )
}

const dotClass = "size-1.5 shrink-0 rounded-full"

/**
 * What the navigation says beside each page, by its path. A failure is marked where it is, not on
 * each page it shows on: a sync's under Syncs, not under the dataset it writes. A count this person
 * may not read is left out, and nothing is read for someone who may not open the Console.
 */
function usePageCounts(enabled: boolean): Readonly<Record<string, PageCount>> {
  const open = { enabled, retry: false, staleTime: 30_000 } as const
  // Someone who stays on a page still sees what begins to fail elsewhere.
  const watched = { ...open, refetchInterval: 60_000 } as const
  const types = useQuery({ ...listObjectTypesOptions(), ...open }).data
  const objects = useQuery({ ...objectCountOptions(), ...open }).data
  const actions = useQuery({ ...listActionsOptions(), ...open }).data
  const workflows = useQuery({ ...listWorkflowsOptions(), ...watched }).data
  const schedules = useQuery({ ...listSchedulesOptions(), ...open }).data
  const connectors = useQuery({ ...listConnectorsOptions(), ...open }).data
  const syncs = useQuery({ ...listSyncsOptions(), ...watched }).data
  const datasets = useQuery({ ...listDatasetsOptions(), ...open }).data
  const pipelines = useQuery({ ...listPipelinesOptions(), ...watched }).data
  const projectionLists = useQuery({ ...listProjectionsOptions(), ...watched }).data
  const active = useQuery({ ...listActiveRunsOptions(), ...open, refetchInterval: 30_000 }).data
  // The marks go by the same day as the pages, so they agree on what fails.
  const syncDay = useRunDay("sync", open)
  const pipelineDay = useRunDay("pipeline", open)
  const projectionDay = useRunDay("projection", open)
  const workflowDay = useRunDay("workflow", open)
  const webhookDay = useRunDay("webhook", open)

  const connectorsFailing = connectorsAtFault(connectors ?? [], syncs ?? [], webhookDay).length
  const projections = projectionLists && Object.values(projectionLists).flat()
  const pipelinesFailing = countWhere(pipelines, pipelineDay, isFailing)
  const projectionsFailing = countWhere(projections, projectionDay, isFailing)
  const workflowsFailing = countWhere(workflows, workflowDay, isFailing)
  return {
    // What the page lists as wrong, but for late runs, which have not failed.
    "/console/overview": {
      running: active?.runs.filter((run) => run.status === "running").length,
      failing:
        countWhere(syncs, syncDay, isSyncAtFault) +
        connectorsFailing +
        pipelinesFailing +
        projectionsFailing +
        workflowsFailing,
    },
    "/console/connectors": { holds: connectors?.length, failing: connectorsFailing },
    "/console/syncs": { holds: syncs?.length, failing: countWhere(syncs, syncDay, isSyncFailing) },
    "/console/datasets": { holds: datasets?.length },
    "/console/pipelines": { holds: pipelines?.length, failing: pipelinesFailing },
    "/console/projections": { holds: projections?.length, failing: projectionsFailing },
    "/console/object-types": { holds: types?.length },
    "/console/objects": { holds: objects },
    "/console/actions": { holds: actions?.length },
    "/console/workflows": { holds: workflows?.length, failing: workflowsFailing },
    "/console/schedules": { holds: schedules?.length },
  }
}

function countWhere<T extends { readonly id: string }>(
  definitions: readonly T[] | undefined,
  day: RunDay,
  fails: (definition: T, day: ReturnType<RunDay["byId"]["get"]>) => boolean
): number {
  return definitions?.filter((each) => fails(each, day.byId.get(each.id))).length ?? 0
}
