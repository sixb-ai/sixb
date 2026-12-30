import type { ListSyncsResponse } from "@sixb/client"
import { getSyncOptions, listSyncRunsOptions, listSyncsOptions } from "@sixb/client/hooks"
import { useQuery } from "@tanstack/react-query"
import { CalendarClock, RefreshCw } from "lucide-react"
import { Link, useParams } from "react-router-dom"
import { folderBack } from "../../folders"
import { scheduleHref, syncHref } from "../../routes"
import { DetailFallback, SectionPage } from "../../section-page"
import {
  apiErrorMessage,
  Facts,
  FailureSummary,
  formatDuration,
  humanize,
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
import { CancelRunButton, isCancellable } from "../definitions/cancel-run"
import { type DefinitionItem, DefinitionList } from "../definitions/definition-list"
import { DefinitionPanel, PANEL_RUNS, pollRuns } from "../definitions/definition-panel"
import { isSyncFailing } from "../definitions/failing"
import { useDefinitionMessages } from "../definitions/messages"
import { useRunDay } from "../definitions/run-day"
import { MetaSkeleton, SkeletonBlock, StatsSkeleton, TrailingSkeleton } from "../skeletons"
import {
  AccountsMeta,
  needsReconnecting,
  SyncStatusPill,
  useAccountsStats,
  useConnectorAccounts,
} from "./accounts"
import { useSyncLiveUpdates } from "./live-updates"
import { type DataMessages, useDataMessages } from "./messages"
import { SchemaPanel } from "./schema"
import { ConnectorIcon, scheduleFacts } from "./shared"
import { WhereItSits } from "./source-strip"
import { SyncButton } from "./sync-button"

/** Console › Syncs: what copies each connector's data into the project, and how its day went. */
export function ConsoleSyncsPage() {
  const messages = useDataMessages()
  const numbers = useNumbers()
  useSyncLiveUpdates()
  const day = useRunDay("sync")
  const { data, error } = useQuery({ ...listSyncsOptions(), retry: false })
  const items = data?.map((sync): DefinitionItem => {
    const { latestRun, connector } = sync
    return {
      id: sync.id,
      folder: sync.folder,
      icon: { key: connector.type, mark: <ConnectorIcon type={connector.type} size="sm" /> },
      failing: isSyncFailing(sync, day.byId.get(sync.id)),
      problem: accountsProblem(sync.accounts, messages),
      lastRanAt: latestRun?.startedAt ?? latestRun?.queuedAt,
      figures: [
        numbers.count(latestRun?.rowsRead),
        formatDuration(latestRun?.startedAt, latestRun?.finishedAt),
      ],
      never: sync.accounts?.total === 0 ? messages.syncs.noAccounts : messages.common.neverRun,
    }
  })

  return (
    <DefinitionList
      page="syncs"
      kind="sync"
      title={messages.syncs.title}
      columns={[messages.syncs.rows, messages.common.took]}
      items={items}
      error={error}
      day={day}
      empty={{
        icon: RefreshCw,
        title: messages.syncs.emptyTitle,
        description: messages.syncs.emptyDescription,
      }}
      panel={(id) => <SyncPanel sync={data?.find((sync) => sync.id === id)} />}
    />
  )
}

/** A sync beside a list. */
export function SyncPanel({ sync }: { readonly sync: ListSyncsResponse[number] | undefined }) {
  const messages = useDataMessages()
  const { open } = useDefinitionMessages()
  const syncId = sync?.id ?? ""
  const runs = useQuery({
    ...listSyncRunsOptions({ query: { syncId, limit: PANEL_RUNS, order: "desc" } }),
    enabled: sync !== undefined,
    retry: false,
    refetchInterval: pollRuns,
  })
  if (!sync) return null

  return (
    <DefinitionPanel
      open={{ label: open.sync, href: syncHref(syncId) }}
      action={<SyncButton key={syncId} sync={syncId} className="flex-wrap gap-y-1" />}
      facts={[
        ...scheduleFacts(sync.triggers, messages),
        { label: messages.common.mode, value: messages.common.modes[sync.mode] },
      ]}
      runs={runs}
      logs="sync"
      cancels="sync"
    >
      <WhereItSits kind="sync" id={syncId} inPanel />
    </DefinitionPanel>
  )
}

/** What is wrong with a sync's accounts, on a sync of an OAuth connector. */
export function accountsProblem(
  accounts: ListSyncsResponse[number]["accounts"],
  { syncs }: DataMessages
): string | undefined {
  if (!accounts) return undefined
  if (accounts.failing > 0) return syncs.failingAccounts(accounts.failing)
  return accounts.needsReconnecting > 0
    ? syncs.needReconnecting(accounts.needsReconnecting)
    : undefined
}

/** One sync: run it, how its runs went, and what it writes. */
export function ConsoleSyncPage() {
  const statusLabels = useRunStatusLabels()
  const messages = useDataMessages()
  const format = useFormat()
  const numbers = useNumbers()
  const syncId = useParams().syncId ?? ""
  // The page's SyncButton keeps this sync and its runs live.
  const syncQuery = useQuery({ ...getSyncOptions({ path: { syncId } }), retry: false })
  const runsQuery = useQuery({
    ...listSyncRunsOptions({ query: { syncId, limit: "20", order: "desc" } }),
    retry: false,
    // Polling covers a dropped event stream while a run is under way.
    refetchInterval: (query) =>
      query.state.data?.runs.some((run) => run.status === "queued" || run.status === "running")
        ? 5000
        : false,
  })
  const sync = syncQuery.data
  const accountsStats = useAccountsStats(sync?.accounts)
  // Runs name their account: the connector's accounts give their labels.
  const accountsQuery = useConnectorAccounts(sync?.connector.id ?? "", sync?.accounts !== undefined)
  const accountLabels = new Map(
    accountsQuery.data?.accounts.map(({ connection }) => [
      connection.id,
      connection.account.label,
    ]) ?? []
  )
  const back = folderBack({ href: "/console/syncs", label: messages.syncs.title }, sync?.folder)

  if (!sync) {
    return (
      <DetailFallback
        section="console"
        page="syncs"
        back={back}
        name={humanize(syncId)}
        id={syncId}
        icon={RefreshCw}
        error={syncQuery.error}
        loading={{
          icon: <SkeletonBlock className="size-12 rounded-xl" />,
          meta: <MetaSkeleton />,
          actions: <SyncButton sync={syncId} variant="default" />,
          children: (
            <>
              <StatsSkeleton
                labels={[
                  messages.common.lastRun,
                  messages.common.started,
                  messages.common.took,
                  messages.syncs.rowsRead,
                ]}
              />
              <PageSection
                title={messages.common.runs}
                description={messages.common.runsDescription}
              >
                <Panel>
                  <RunsSkeleton />
                </Panel>
              </PageSection>
            </>
          ),
        }}
      />
    )
  }

  // On a sync of an OAuth connector, the latest run is one account's: the accounts describe it.
  const latestRun = sync.accounts ? null : sync.latestRun
  // A failed latest run gets its own panel; its row leaves the failure out rather than repeat it.
  const failedLatest = latestRun?.status === "failed" && latestRun.error ? latestRun : null
  const dataset = sync.target.dataset
  const datasetHref = `/console/datasets/${encodeURIComponent(dataset.id)}`

  return (
    <SectionPage
      section="console"
      page="syncs"
      back={back}
      icon={<ConnectorIcon type={sync.connector.type} size="lg" />}
      title={humanize(sync.id)}
      meta={
        <>
          <SyncStatusPill sync={sync} />
          <span>{messages.common.modes[sync.mode]}</span>
          <MetaDot />
          <Link to={datasetHref} className="hover:text-foreground hover:underline">
            {messages.common.writes(dataset.id)}
          </Link>
          {sync.accounts ? (
            <AccountsMeta
              summary={sync.accounts}
              href={`/console/connectors/${encodeURIComponent(sync.connector.id)}`}
            />
          ) : null}
        </>
      }
      actions={<SyncButton sync={sync.id} variant="default" />}
    >
      <Stats
        items={
          accountsStats ?? [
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
            { label: messages.syncs.rowsRead, value: numbers.count(latestRun?.rowsRead) },
          ]
        }
      />

      {failedLatest?.error ? (
        <PageSection title={messages.common.lastRunFailed}>
          <Panel>
            <div className="px-5 py-4">
              <FailureSummary failure={failedLatest.error} />
            </div>
          </Panel>
        </PageSection>
      ) : null}

      <WhereItSits kind="sync" id={sync.id} />

      <PageSection title={messages.common.runs} description={messages.common.runsDescription}>
        <Panel>
          {runsQuery.isPending ? (
            <RunsSkeleton />
          ) : runsQuery.isError ? (
            isUnrecorded(runsQuery.error) ? (
              <UnrecordedHistory what={messages.syncs.runWhat} />
            ) : (
              <PanelEmpty
                tone="error"
                icon={RefreshCw}
                title={messages.common.runs}
                description={apiErrorMessage(runsQuery.error, messages.common.loadFailed)}
              />
            )
          ) : runsQuery.data.runs.length === 0 ? (
            <PanelEmpty icon={RefreshCw} title={messages.common.noRunsTitle} />
          ) : (
            runsQuery.data.runs.map((run) => (
              <PanelRow
                key={run.id}
                title={format.dateTime(run.startedAt ?? run.queuedAt)}
                meta={
                  <>
                    {run.connectionId ? (
                      <>
                        <span className="truncate">
                          {accountLabels.get(run.connectionId) ?? run.connectionId}
                        </span>
                        <MetaDot />
                      </>
                    ) : null}
                    <span>{messages.common.modes[run.mode]}</span>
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
                    {run.rowsRead !== undefined ? (
                      <>
                        <MetaDot />
                        <span className="tabular-nums">
                          {messages.common.rows(run.rowsRead, numbers.count(run.rowsRead))}
                        </span>
                      </>
                    ) : null}
                    {run.output ? (
                      <>
                        <MetaDot />
                        <Link
                          to={`${datasetHref}?version=${encodeURIComponent(run.output.versionId)}`}
                          className="font-mono text-xs hover:text-foreground hover:underline"
                        >
                          {run.output.versionId.slice(0, 12)}
                        </Link>
                      </>
                    ) : null}
                    {run.commitMessage ? (
                      <>
                        <MetaDot />
                        <span className="truncate">{run.commitMessage}</span>
                      </>
                    ) : null}
                  </>
                }
                trailing={
                  needsReconnecting(run) ? (
                    <Pill tone="warn">{messages.syncs.needsReconnecting}</Pill>
                  ) : (
                    <>
                      <RunStatusPill status={run.status} />
                      {isCancellable(run.status) ? (
                        <CancelRunButton compact kind="sync" runId={run.id} name={sync.id} />
                      ) : null}
                    </>
                  )
                }
              >
                {run.error && run.id !== failedLatest?.id && !needsReconnecting(run) ? (
                  <FailureSummary failure={run.error} compact />
                ) : null}
              </PanelRow>
            ))
          )}
        </Panel>
      </PageSection>

      <PageSection title={messages.common.details}>
        <Panel>
          <Facts
            items={[
              {
                label: messages.syncs.connector,
                value: (
                  <Link
                    to={`/console/connectors/${encodeURIComponent(sync.connector.id)}`}
                    className="hover:underline"
                  >
                    {humanize(sync.connector.id)}
                  </Link>
                ),
              },
              {
                label: messages.syncs.dataset,
                value: (
                  <Link to={datasetHref} className="font-mono text-xs hover:underline">
                    {dataset.id}
                  </Link>
                ),
              },
              { label: messages.common.mode, value: messages.common.modes[sync.mode] },
              ...(sync.triggers.length > 0
                ? [
                    {
                      label: messages.common.schedules,
                      value: (
                        <span className="flex flex-wrap gap-1.5">
                          {sync.triggers.map((trigger) => (
                            <Link
                              key={trigger.scheduleId}
                              to={scheduleHref(trigger.scheduleId)}
                              className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-0.5 font-mono text-xs transition-colors hover:border-foreground/25"
                            >
                              <CalendarClock className="size-3.5 text-muted-foreground" />
                              {trigger.scheduleId}
                            </Link>
                          ))}
                        </span>
                      ),
                    },
                  ]
                : []),
            ]}
          />
        </Panel>
      </PageSection>

      <SchemaPanel dataset={dataset} />
    </SectionPage>
  )
}

/** A sync's runs while they load: rows with no mark, each ending in its status. */
function RunsSkeleton() {
  return <PanelSkeleton rows={3} leading="none" trailing={<TrailingSkeleton />} />
}
