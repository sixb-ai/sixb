import { listWorkflowRunsOptions, listWorkflowsOptions } from "@sixb/client/hooks"
import { useQuery } from "@tanstack/react-query"
import { Search, Workflow } from "lucide-react"
import { useMemo } from "react"
import { useSearchParams } from "react-router-dom"
import { FolderContents, noItems, useFolderBrowser } from "../../folders"
import { workflowRunHref } from "../../routes"
import { SectionPage } from "../../section-page"
import {
  PageSection,
  Panel,
  PanelEmpty,
  PanelRow,
  RunStatusPill,
  useLoadFailure,
} from "../../section-ui"
import { LateEvents } from "../late-events"
import { CardSkeleton, CountSkeleton } from "../skeletons"
import { CollectionToolbar } from "./components/collection-toolbar"
import { useWorkflowLiveUpdates } from "./hooks/workflow-live-updates"
import { humanizeIdentifier } from "./lib/labels"
import { runTitle } from "./workflows/labels"
import { useWorkflowMessages } from "./workflows/messages"
import { useRunTime } from "./workflows/run-time"
import type { WorkflowSummary } from "./workflows/utils"
import { WorkflowCard } from "./workflows/workflow-card"

/** Console › Workflows: every workflow with its latest run; each opens its canvas. */
export function ConsoleWorkflowsPage() {
  const messages = useWorkflowMessages().list
  useWorkflowLiveUpdates()
  const workflowsQuery = useQuery({ ...listWorkflowsOptions(), retry: false })
  const [searchParams, setSearchParams] = useSearchParams()
  const workflows = workflowsQuery.data ?? noItems
  const count = workflowsQuery.data?.length
  const query = searchParams.get("q") ?? ""
  const normalizedQuery = query.trim().toLowerCase()
  const filteredWorkflows = useMemo(() => {
    if (!normalizedQuery) return workflows
    return workflows.filter((workflow) => workflowSearchText(workflow).includes(normalizedQuery))
  }, [normalizedQuery, workflows])
  const browser = useFolderBrowser({
    items: filteredWorkflows,
    title: messages.title,
    description: messages.description,
    meta: workflowsQuery.isPending ? (
      <CountSkeleton />
    ) : count === undefined ? undefined : (
      <span>{messages.count(count)}</span>
    ),
    narrowed: normalizedQuery.length > 0,
  })

  const updateQuery = (value: string) => {
    setSearchParams(
      (previous) => {
        const next = new URLSearchParams(previous)
        if (value) next.set("q", value)
        else next.delete("q")
        return next
      },
      { replace: true }
    )
  }

  const toolbar = (
    <CollectionToolbar
      search={{
        value: query,
        onChange: updateQuery,
        placeholder: messages.search,
      }}
      // The header counts every workflow; while searching, this counts the matches.
      actions={
        normalizedQuery && !workflowsQuery.isPending ? (
          <p className="px-1 text-xs tabular-nums text-muted-foreground">
            {messages.matches(filteredWorkflows.length, workflows.length)}
          </p>
        ) : undefined
      }
    />
  )

  return (
    <SectionPage section="console" page="workflows" width="wide" {...browser.frame}>
      <LateEvents />
      {workflowsQuery.isPending ? (
        <section className="-mt-4 space-y-4">
          {toolbar}
          <div className="grid grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-2">
            {Array.from({ length: 4 }, (_, index) => (
              <CardSkeleton key={index} />
            ))}
          </div>
        </section>
      ) : workflowsQuery.isError ? (
        <WorkflowsFailure error={workflowsQuery.error} />
      ) : workflows.length === 0 ? (
        // A deploy that removed the last workflow leaves its runs to cancel all the same.
        <section className="space-y-4">
          <PanelEmpty
            icon={Workflow}
            title={messages.noneTitle}
            description={messages.noneDescription}
          />
          <RemovedWorkflowRuns />
        </section>
      ) : (
        <section className="-mt-4 space-y-4">
          {toolbar}
          {filteredWorkflows.length === 0 ? (
            <PanelEmpty
              icon={Search}
              title={messages.noMatchTitle}
              description={messages.noMatchDescription}
            />
          ) : (
            <FolderContents browser={browser} rootLabel={messages.title}>
              {(shown) => (
                <div className="grid grid-cols-[minmax(0,1fr)] gap-3 lg:grid-cols-2">
                  {shown.map((workflow) => (
                    <WorkflowCard key={workflow.id} workflow={workflow} />
                  ))}
                </div>
              )}
            </FolderContents>
          )}
          <RemovedWorkflowRuns />
        </section>
      )}
    </SectionPage>
  )
}

/**
 * Runs still in progress of workflows a deploy removed: each opens its page, where it can be
 * cancelled. The server finds them, however many runs came since.
 */
function RemovedWorkflowRuns() {
  const messages = useWorkflowMessages().list
  const runTime = useRunTime()
  const runsQuery = useQuery({
    ...listWorkflowRunsOptions({
      query: { removedWorkflows: "true", limit: "100", order: "desc" },
    }),
    retry: false,
  })
  const orphaned = runsQuery.data?.runs ?? []
  if (orphaned.length === 0) return null

  return (
    <PageSection title={messages.removedTitle} description={messages.removedDescription}>
      <Panel>
        {orphaned.map((run) => (
          <PanelRow
            key={run.id}
            href={workflowRunHref(run.id)}
            title={runTitle(run)}
            meta={<span className="first-letter:uppercase">{runTime(run)}</span>}
            trailing={<RunStatusPill status={run.status} />}
          />
        ))}
      </Panel>
    </PageSection>
  )
}

function WorkflowsFailure({ error }: { readonly error: unknown }) {
  const failure = useLoadFailure(error)
  return (
    <PanelEmpty
      tone="error"
      icon={Workflow}
      title={failure.title}
      description={failure.description}
    />
  )
}

function workflowSearchText(workflow: WorkflowSummary): string {
  const nodeValues = workflow.nodes.flatMap((node) => [
    node.key,
    node.type,
    "objectTypeId" in node ? (node.objectTypeId ?? "") : "",
    "agentId" in node ? node.agentId : "",
  ])
  return [
    workflow.id,
    humanizeIdentifier(workflow.id),
    workflow.folder ?? "",
    ...Object.keys(workflow.input ?? {}),
    ...workflow.triggers.map((trigger) => trigger.scheduleId),
    ...nodeValues,
  ]
    .join(" ")
    .toLowerCase()
}
