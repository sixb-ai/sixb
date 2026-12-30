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
  connectorsToReconnect,
  isFailing,
  isSyncAtFault,
  isSyncFailing,
} from "../pages/console/definitions/failing"
import { useDefinitionMessages } from "../pages/console/definitions/messages"
import type { NavEntry, NavItem } from "../shell/nav-items"
import type { AppSectionId } from "./catalog"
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
 * The section's pages this person may open, as its navigation lists them: each with its count, and
 * a mark where something fails.
 */
export function useSectionPages(id: AppSectionId | undefined): readonly NavEntry[] {
  const section = useSections().find((candidate) => candidate.id === id)
  const counts = usePageCounts(section?.id)
  if (!section) return []

  const counted = (item: NavItem): NavItem => {
    const count = counts[item.href]
    const says = count && (count.holds !== undefined || count.failing || count.running)
    return says ? { ...item, badge: <CountBadge {...count} /> } : item
  }
  return section.pages.map((entry): NavEntry =>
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
 * What a section's navigation says beside its pages, by page path. Read only while that section is
 * open; a count this person may not read is left out.
 */
function usePageCounts(section: AppSectionId | undefined): Readonly<Record<string, PageCount>> {
  const open = { enabled: section === "console", retry: false, staleTime: 30_000 } as const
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
  if (section !== "console") return {}

  const projections = projectionLists && Object.values(projectionLists).flat()
  const pipelinesFailing = pipelines?.filter(isFailing).length ?? 0
  const projectionsFailing = projections?.filter(isFailing).length ?? 0
  const workflowsFailing = workflows?.filter(isFailing).length ?? 0
  return {
    // What the page lists as wrong, but for late runs: those take a day of runs to tell.
    "/console/overview": {
      running: active?.runs.filter((run) => run.status === "running").length,
      failing:
        (syncs?.filter(isSyncAtFault).length ?? 0) +
        connectorsToReconnect(syncs ?? []).size +
        pipelinesFailing +
        projectionsFailing +
        workflowsFailing,
    },
    "/console/connectors": { holds: connectors?.length },
    "/console/syncs": { holds: syncs?.length, failing: syncs?.filter(isSyncFailing).length },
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
