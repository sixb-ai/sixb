import type { ListProjectionRunsResponse } from "@sixb/client"
import {
  events,
  getProjectionOptions,
  listProjectionRunsOptions,
  listProjectionsOptions,
  retryProjectionRunMutation,
  useEvents,
} from "@sixb/client/hooks"
import { Button } from "@sixb/ui/components"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { Activity, ArrowRight, Box, Layers, Link2, Loader2, RotateCw } from "lucide-react"
import { type ComponentType, type ReactNode, useState } from "react"
import { Link, useParams } from "react-router-dom"
import { folderBack } from "../../folders"
import { datasetHref, projectionHref } from "../../routes"
import { DetailFallback, notify, SectionPage } from "../../section-page"
import {
  apiErrorMessage,
  Facts,
  FailureSummary,
  formatDuration,
  humanize,
  IconTile,
  isUnrecorded,
  MetaDot,
  PageSection,
  Panel,
  PanelEmpty,
  PanelRow,
  PanelSkeleton,
  Pill,
  RunStatusPill,
  Stats,
  UnrecordedHistory,
  useFormat,
  useNumbers,
  useRunStatusLabels,
} from "../../section-ui"
import { CancelRunButton, isCancellable, refreshRuns } from "../definitions/cancel-run"
import { type DefinitionItem, DefinitionList } from "../definitions/definition-list"
import { DefinitionPanel, PANEL_RUNS, pollRuns } from "../definitions/definition-panel"
import { useDefinitionMessages } from "../definitions/messages"
import { DAY_REFRESH_MS, useRunDay } from "../definitions/run-day"
import { useRunFigures } from "../definitions/run-figures"
import { MetaSkeleton, SkeletonBlock, StatsSkeleton, TrailingSkeleton } from "../skeletons"
import { useDataMessages } from "./messages"
import type { Projection } from "./source-chain"
import { WhereItSits } from "./source-strip"

type ProjectionRun = ListProjectionRunsResponse["runs"][number]
type ProjectionKind = "object" | "link" | "telemetry"

const kindIcons: Record<ProjectionKind, ComponentType<{ readonly className?: string }>> = {
  object: Box,
  link: Link2,
  telemetry: Activity,
}

function kindOf(projection: Pick<Projection, "_tag">): ProjectionKind {
  if (projection._tag === "ObjectProjectionDefinition") return "object"
  if (projection._tag === "LinkProjectionDefinition") return "link"
  return "telemetry"
}

/** What a projection fills: an object type, or the two ends of a link. */
function targetOf(projection: Projection): string {
  return projection._tag === "LinkProjectionDefinition"
    ? `${projection.sourceObjectTypeId} → ${projection.targetObjectTypeId}`
    : projection.objectTypeId
}

const RUN_POLL_MS = 5000
// A commit queues its run when the orchestrator dispatches the commit event, or at the latest on
// the orchestrator's next 30s reconciliation pass.
const COMMIT_WATCH_MS = 60_000

/** Runs publish no events: poll while one is pending, or for a while after its dataset commits. */
export function projectionRunsPollInterval(
  runs: readonly Pick<ProjectionRun, "status">[],
  committedAt: number,
  now = Date.now()
): number | false {
  const pending = runs.some((run) => run.status === "queued" || run.status === "running")
  return pending || now - committedAt < COMMIT_WATCH_MS ? RUN_POLL_MS : false
}

/** Console › Projections: how datasets become objects, links and telemetry, and how the day went. */
export function ConsoleProjectionsPage() {
  const messages = useDataMessages()
  const day = useRunDay("projection")
  const figures = useRunFigures(day)
  const { data, error } = useQuery({
    ...listProjectionsOptions(),
    retry: false,
    // Its runs publish no events: read again as often as their day is.
    refetchInterval: DAY_REFRESH_MS,
  })
  const projections: readonly Projection[] | undefined = data && Object.values(data).flat()
  const items = projections?.map((projection): DefinitionItem => {
    const { id, folder, datasetId, latestRun } = projection
    return {
      id,
      folder,
      keywords: [messages.projections.kinds[kindOf(projection)], datasetId, targetOf(projection)],
      ...figures.of(id, latestRun),
      panel: <ProjectionPanel projection={projection} />,
    }
  })

  return (
    <DefinitionList
      page="projections"
      kind="projection"
      title={messages.projections.title}
      columns={figures.columns}
      items={items}
      error={error}
      day={day}
      empty={{
        icon: Layers,
        title: messages.projections.emptyTitle,
        description: messages.projections.emptyDescription,
      }}
    />
  )
}

/** A projection beside a list. */
export function ProjectionPanel({ projection }: { readonly projection: Projection }) {
  const messages = useDataMessages().projections
  const { open } = useDefinitionMessages()
  const projectionId = projection.id
  const runs = useQuery({
    ...listProjectionRunsOptions({ query: { projectionId, limit: PANEL_RUNS, order: "desc" } }),
    retry: false,
    refetchInterval: pollRuns,
  })

  return (
    <DefinitionPanel
      open={{ label: open.projection, href: projectionHref(projectionId) }}
      action={<RetryProjectionButton runs={runs.data} variant="outline" />}
      facts={[
        {
          label: messages.fills,
          value: `${messages.kinds[kindOf(projection)]} · ${targetOf(projection)}`,
        },
      ]}
      runs={runs}
      logs="projection"
      cancels={runs.data?.canCancel ? "projection" : undefined}
    >
      <WhereItSits kind="projection" id={projectionId} inPanel />
    </DefinitionPanel>
  )
}

/**
 * Applies a projection's latest run again when it failed or was cancelled: it starts by itself only
 * when its dataset changes, and what that run left out waits until then.
 */
function RetryProjectionButton({
  runs,
  variant,
}: {
  readonly runs: ListProjectionRunsResponse | undefined
  readonly variant?: "outline"
}) {
  const messages = useDataMessages().projections
  const queryClient = useQueryClient()
  const retry = useMutation({
    ...retryProjectionRunMutation(),
    onSuccess: () => notify.success(messages.retried),
    onError: (error) => notify.error(apiErrorMessage(error, messages.retryFailed)),
    onSettled: () => refreshRuns(queryClient, "projection"),
  })
  const latest = runs?.runs.find((run) => run.status !== "superseded")
  if (!runs?.canCancel || (latest?.status !== "failed" && latest?.status !== "cancelled")) {
    return null
  }

  return (
    <Button
      type="button"
      size="sm"
      variant={variant}
      disabled={retry.isPending}
      onClick={() => retry.mutate({ path: { runId: latest.id } })}
    >
      {retry.isPending ? <Loader2 className="animate-spin" /> : <RotateCw />}
      {messages.retry}
    </Button>
  )
}

/** One projection: what it reads and fills, field by field, and its runs. */
export function ConsoleProjectionPage() {
  const statusLabels = useRunStatusLabels()
  const messages = useDataMessages()
  const format = useFormat()
  const numbers = useNumbers()
  const projectionId = useParams().projectionId ?? ""
  const projectionQuery = useQuery({
    ...getProjectionOptions({ path: { projectionId } }),
    retry: false,
  })
  const datasetId = projectionQuery.data?.datasetId ?? ""
  const [committedAt, setCommittedAt] = useState(0)
  useEvents(
    events.datasets(),
    (event) => {
      if (event.payload.datasetId === datasetId) setCommittedAt(Date.now())
    },
    { enabled: datasetId.length > 0 }
  )
  const runsQuery = useQuery({
    ...listProjectionRunsOptions({ query: { projectionId, limit: "20", order: "desc" } }),
    retry: false,
    refetchInterval: (query) =>
      projectionRunsPollInterval(query.state.data?.runs ?? [], committedAt),
  })

  const projection = projectionQuery.data
  const back = folderBack(
    { href: "/console/projections", label: messages.projections.title },
    projection?.folder
  )

  if (!projection) {
    return (
      <DetailFallback
        section="console"
        page="projections"
        back={back}
        name={humanize(projectionId)}
        id={projectionId}
        icon={Layers}
        error={projectionQuery.error}
        loading={{
          icon: <SkeletonBlock className="size-11 rounded-xl" />,
          meta: <MetaSkeleton />,
          children: (
            <StatsSkeleton
              labels={[
                messages.common.lastRun,
                messages.common.started,
                messages.common.took,
                messages.projections.rowsRead,
              ]}
            />
          ),
        }}
      />
    )
  }

  const kind = kindOf(projection)
  const runs = runsQuery.data?.runs ?? []
  // A superseded run never counts as the latest: the run that replaced it does.
  const latestRun = runs.find((run) => run.status !== "superseded") ?? projection.latestRun ?? null
  // A failed latest run gets its own panel; its row leaves the failure out rather than repeat it.
  const failedLatest = latestRun?.status === "failed" && latestRun.error ? latestRun : null

  return (
    <SectionPage
      section="console"
      page="projections"
      back={back}
      icon={<IconTile icon={kindIcons[kind]} size="lg" />}
      title={humanize(projection.id)}
      actions={<RetryProjectionButton runs={runsQuery.data} />}
      meta={
        <>
          {latestRun ? (
            <RunStatusPill status={latestRun.status} />
          ) : (
            <Pill tone="muted">{messages.common.neverRun}</Pill>
          )}
          <span>{messages.projections.kinds[kind]}</span>
          <MetaDot />
          <span className="inline-flex items-center gap-1">
            <Link
              to={datasetHref(projection.datasetId)}
              className="font-mono text-xs hover:text-foreground hover:underline"
            >
              {projection.datasetId}
            </Link>
            <ArrowRight className="size-3" />
            <span>{targetOf(projection)}</span>
          </span>
        </>
      }
    >
      <Stats
        items={[
          {
            label: messages.common.lastRun,
            value: latestRun ? (
              statusLabels[latestRun.status]
            ) : (
              <span className="text-muted-foreground">{messages.common.neverRun}</span>
            ),
          },
          {
            label: messages.common.started,
            value: latestRun ? format.relative(latestRun.startedAt ?? latestRun.queuedAt) : "—",
          },
          {
            label: messages.common.took,
            value: formatDuration(latestRun?.startedAt, latestRun?.finishedAt),
          },
          {
            label: messages.projections.rowsRead,
            value: latestRun ? numbers.count(rowsRead(latestRun.progress)) : "—",
          },
        ]}
      />

      {failedLatest?.error ? (
        <PageSection
          title={messages.common.lastRunFailed}
          description={
            projection._tag === "TelemetryProjectionDefinition"
              ? undefined
              : messages.projections.lastRunFailedDescription
          }
        >
          <Panel>
            <div className="px-5 py-4">
              <FailureSummary failure={failedLatest.error} />
            </div>
          </Panel>
        </PageSection>
      ) : null}

      <WhereItSits kind="projection" id={projection.id} />

      <PageSection
        title={messages.projections.mappingTitle}
        description={messages.projections.mappingDescription}
      >
        <Panel>
          <Mapping projection={projection} />
        </Panel>
      </PageSection>

      <PageSection
        title={messages.common.runs}
        description={
          projection._tag === "TelemetryProjectionDefinition"
            ? messages.common.runsDescription
            : messages.projections.runsDescription
        }
      >
        <Panel>
          {runsQuery.isPending ? (
            <PanelSkeleton rows={3} leading="none" trailing={<TrailingSkeleton />} />
          ) : runsQuery.isError ? (
            isUnrecorded(runsQuery.error) ? (
              <UnrecordedHistory what={messages.projections.runWhat} />
            ) : (
              <PanelEmpty
                tone="error"
                icon={Layers}
                title={messages.common.runs}
                description={apiErrorMessage(runsQuery.error, messages.common.loadFailed)}
              />
            )
          ) : runs.length === 0 ? (
            <PanelEmpty icon={Layers} title={messages.common.noRunsTitle} />
          ) : (
            runs.map((run) => (
              <PanelRow
                key={run.id}
                muted={run.status === "superseded"}
                title={format.dateTime(run.startedAt ?? run.queuedAt)}
                meta={
                  <>
                    <Link
                      to={datasetHref(projection.datasetId, run.identity.datasetVersion.versionId)}
                      className="font-mono text-xs hover:text-foreground hover:underline"
                    >
                      {run.identity.datasetVersion.versionId.slice(0, 12)}
                    </Link>
                    <MetaDot />
                    <span className="tabular-nums">
                      {messages.common.rows(
                        rowsRead(run.progress),
                        numbers.count(rowsRead(run.progress))
                      )}
                    </span>
                    {run.progress.sourceRowsSkipped > 0 ? (
                      <>
                        <MetaDot />
                        <span className="tabular-nums">
                          {messages.projections.rowsSkipped(
                            run.progress.sourceRowsSkipped,
                            numbers.count(run.progress.sourceRowsSkipped)
                          )}
                        </span>
                      </>
                    ) : null}
                    {run.finishedAt ? (
                      <>
                        <MetaDot />
                        <span className="tabular-nums">
                          {formatDuration(run.startedAt, run.finishedAt)}
                        </span>
                      </>
                    ) : null}
                    {run.attempt > 1 ? (
                      <>
                        <MetaDot />
                        <span>{messages.common.attempt(run.attempt)}</span>
                      </>
                    ) : null}
                  </>
                }
                trailing={
                  <>
                    <RunStatusPill status={run.status} />
                    {runsQuery.data?.canCancel && isCancellable(run.status) ? (
                      <CancelRunButton
                        compact
                        kind="projection"
                        runId={run.id}
                        name={projection.id}
                      />
                    ) : null}
                  </>
                }
              >
                {run.error && run.id !== failedLatest?.id ? (
                  <FailureSummary failure={run.error} compact />
                ) : null}
              </PanelRow>
            ))
          )}
        </Panel>
      </PageSection>
    </SectionPage>
  )
}

function Mapping({ projection }: { readonly projection: Projection }) {
  const messages = useDataMessages().projections
  const column = (name: string) => <span className="font-mono text-xs">{name}</span>

  if (projection._tag === "LinkProjectionDefinition") {
    return (
      <Facts
        items={[
          {
            label: messages.link,
            value: <span className="font-mono text-xs">{projection.linkId}</span>,
          },
          {
            label: messages.sourceField,
            value: (
              <MappedTo column={column(projection.sourceField)}>
                {projection.sourceObjectTypeId}
              </MappedTo>
            ),
          },
          {
            label: messages.targetField,
            value: (
              <MappedTo column={column(projection.targetField)}>
                {projection.targetObjectTypeId}
              </MappedTo>
            ),
          },
        ]}
      />
    )
  }

  if (projection._tag === "TelemetryProjectionDefinition") {
    return (
      <Facts
        items={[
          { label: messages.objectIdField, value: column(projection.objectIdField) },
          { label: messages.atField, value: column(projection.atField) },
          ...Object.entries(projection.properties).map(([property, source]) => ({
            label: property,
            value: (
              <span className="flex flex-wrap items-center gap-x-2">
                {column(source.valueField)}
                {source.unitField ? (
                  <span className="text-muted-foreground">
                    {messages.unitField(source.unitField)}
                  </span>
                ) : null}
              </span>
            ),
          })),
        ]}
      />
    )
  }

  const conflict = projection.conflictResolution
  return (
    <Facts
      items={[
        ...Object.entries(projection.properties).map(([property, source]) => ({
          label: property,
          value: column(source),
        })),
        ...Object.entries(projection.links).map(([link, source]) => ({
          label: link,
          value: (
            <MappedTo column={column(source.sourceField ?? source.sourcePropertyId ?? link)}>
              {messages.linkTarget(source.targetObjectTypeId)}
            </MappedTo>
          ),
        })),
        {
          label: messages.conflict,
          value:
            conflict.strategy === "editsWin"
              ? messages.editsWin
              : messages.mostRecent(conflict.sourceTimestamp),
        },
        {
          label: messages.missing,
          value: projection.missing === "remove" ? messages.missingRemove : messages.missingKeep,
        },
      ]}
    />
  )
}

function MappedTo({
  column,
  children,
}: {
  readonly column: ReactNode
  readonly children: ReactNode
}) {
  return (
    <span className="flex flex-wrap items-center gap-x-2">
      {column}
      <ArrowRight className="size-3 text-muted-foreground" />
      <span>{children}</span>
    </span>
  )
}

/** An incremental run reads what changed since the last version, not the rows of its own. */
function rowsRead({
  sourceChangesRead,
  sourceRowsRead,
}: ListProjectionRunsResponse["runs"][number]["progress"]): number {
  return sourceChangesRead ?? sourceRowsRead
}
