import { listWorkflowRunsOptions, listWorkflowsOptions } from "@sixb/client/hooks"
import { useQuery } from "@tanstack/react-query"
import { Workflow } from "lucide-react"
import { workflowHref, workflowRunHref } from "../../routes"
import { PageSection, Panel, PanelRow, RunStatusPill } from "../../section-ui"
import { useDataMessages } from "../data/messages"
import { scheduleFacts } from "../data/shared"
import { type DefinitionItem, DefinitionList } from "../definitions/definition-list"
import { DefinitionPanel, PANEL_RUNS, pollRuns } from "../definitions/definition-panel"
import { useDefinitionMessages } from "../definitions/messages"
import { useRunDay } from "../definitions/run-day"
import { useRunFigures } from "../definitions/run-figures"
import { useWorkflowLiveUpdates } from "./hooks/workflow-live-updates"
import { runTitle } from "./workflows/labels"
import { useWorkflowMessages } from "./workflows/messages"
import { RequestWorkflowRunDialog } from "./workflows/request-run-dialog"
import { useRunTime } from "./workflows/run-time"
import type { WorkflowSummary } from "./workflows/utils"

/** Console › Workflows: what runs on its own, and how its day went. */
export function ConsoleWorkflowsPage() {
  const messages = useWorkflowMessages().list
  useWorkflowLiveUpdates()
  const day = useRunDay("workflow")
  const figures = useRunFigures(day)
  const { data, error } = useQuery({ ...listWorkflowsOptions(), retry: false })
  const items = data?.map((workflow): DefinitionItem => ({
    id: workflow.id,
    folder: workflow.folder,
    keywords: workflowKeywords(workflow),
    ...figures.of(workflow.id, workflow.latestRun),
  }))

  return (
    <DefinitionList
      page="workflows"
      kind="workflow"
      title={messages.title}
      columns={figures.columns}
      items={items}
      error={error}
      day={day}
      empty={{
        icon: Workflow,
        title: messages.noneTitle,
        description: messages.noneDescription,
      }}
      panel={(id) => <WorkflowPanel workflow={data?.find((workflow) => workflow.id === id)} />}
    >
      {/* A deploy that removed the last workflow leaves its runs to cancel all the same. */}
      <RemovedWorkflowRuns />
    </DefinitionList>
  )
}

/** A workflow beside a list. */
export function WorkflowPanel({ workflow }: { readonly workflow: WorkflowSummary | undefined }) {
  const messages = useDataMessages()
  const { open } = useDefinitionMessages()
  const workflowId = workflow?.id ?? ""
  const runs = useQuery({
    ...listWorkflowRunsOptions({ query: { workflowId, limit: PANEL_RUNS, order: "desc" } }),
    enabled: workflow !== undefined,
    retry: false,
    refetchInterval: pollRuns,
  })
  if (!workflow) return null

  return (
    <DefinitionPanel
      open={{ label: open.workflow, href: workflowHref(workflowId) }}
      action={
        <RequestWorkflowRunDialog
          key={workflowId}
          workflow={workflow}
          trigger={{ variant: "outline", size: "sm" }}
        />
      }
      facts={scheduleFacts(workflow.triggers, messages)}
      runs={runs}
      runHref={workflowRunHref}
      logs="workflow"
      cancels="workflow"
    />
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

/** A workflow's steps, inputs and schedules, by which a search finds it. */
function workflowKeywords(workflow: WorkflowSummary): readonly string[] {
  return [
    ...Object.keys(workflow.input ?? {}),
    ...workflow.triggers.map((trigger) => trigger.scheduleId),
    ...workflow.nodes.flatMap((node) => [
      node.key,
      node.type,
      ...("objectTypeId" in node && node.objectTypeId ? [node.objectTypeId] : []),
      ...("agentId" in node && typeof node.agentId === "string" ? [node.agentId] : []),
    ]),
  ]
}
