import { client, type ListConnectorsResponse, type ListSyncsResponse } from "@sixb/client"
import {
  getConnectorOptions,
  listConnectorsOptions,
  listSyncsOptions,
  listWebhookRunsOptions,
} from "@sixb/client/hooks"
import { useLocale } from "@sixb/ui/lib/i18n"
import { useQuery } from "@tanstack/react-query"
import { Cable, RefreshCw, Webhook } from "lucide-react"
import { useMemo } from "react"
import { useParams } from "react-router-dom"
import { ConsolePanelSection } from "../../../shell/console-panel"
import { folderBack } from "../../folders"
import { connectorHref, syncHref } from "../../routes"
import { DetailFallback, SectionPage } from "../../section-page"
import {
  apiErrorMessage,
  CopyButton,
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
  UnrecordedHistory,
  useFormat,
  useNumbers,
} from "../../section-ui"
import { age, useNow } from "../definitions/clock"
import { type DefinitionItem, DefinitionList } from "../definitions/definition-list"
import {
  DefinitionPanel,
  LatestRuns,
  PANEL_RUNS,
  PanelDefinition,
  PanelNote,
  pollRuns,
} from "../definitions/definition-panel"
import { connectorsToReconnect, isSyncAtFault, isSyncFailing } from "../definitions/failing"
import { useDefinitionMessages } from "../definitions/messages"
import { mergedRunDay, type RunDay, useRunDay } from "../definitions/run-day"
import { MetaSkeleton, SkeletonBlock, TrailingSkeleton } from "../skeletons"
import { ConnectorAccountsSection, SyncStatusPill, SyncTimeMeta } from "./accounts"
import { useSyncLiveUpdates } from "./live-updates"
import { useDataMessages } from "./messages"
import { ConnectorIcon } from "./shared"
import { accountsProblem } from "./syncs"

/** Console › Connectors: the services this project reads from, on the day of their syncs and webhooks. */
export function ConsoleConnectorsPage() {
  const messages = useDataMessages()
  const definitions = useDefinitionMessages()
  const locale = useLocale()
  const numbers = useNumbers()
  useSyncLiveUpdates()
  const syncDay = useRunDay("sync")
  const webhookDay = useRunDay("webhook")
  const connectorsQuery = useQuery({ ...listConnectorsOptions(), retry: false })
  const syncsQuery = useQuery({ ...listSyncsOptions(), retry: false })
  const connectors = connectorsQuery.data
  const syncs = syncsQuery.data
  const day = useMemo(
    () =>
      mergedRunDay(
        [syncDay, webhookDay],
        (connectors ?? []).map(({ id, syncIds, webhooks }) => ({
          id,
          days: [
            ...syncIds.map((syncId) => syncDay.byId.get(syncId)),
            ...webhooks.map((webhook) => webhookDay.byId.get(webhookRunId(id, webhook.id))),
          ],
        }))
      ),
    [connectors, syncDay, webhookDay]
  )
  const now = useNow() + day.behindMs
  const toReconnect = connectorsToReconnect(syncs ?? [])

  const items =
    syncs &&
    connectors?.map((connector): DefinitionItem => {
      const { id, folder, type, syncIds, webhooks } = connector
      const own = syncs.filter((sync) => sync.connector.id === id)
      const signedOut = toReconnect.get(id) ?? 0
      const failingSyncs = own.filter((sync) => isSyncAtFault(sync, syncDay.byId.get(sync.id)))
      const failingWebhooks = webhooks.filter(
        (webhook) => webhookDay.byId.get(webhookRunId(id, webhook.id))?.failing
      )
      const problem =
        signedOut > 0
          ? messages.syncs.needReconnecting(signedOut)
          : failingSyncs.length > 0
            ? messages.connectors.failingSyncs(failingSyncs.length)
            : failingWebhooks.length > 0
              ? messages.connectors.failingWebhooks(failingWebhooks.length)
              : undefined
      const lastRanAt = [
        day.byId.get(id)?.latest.startedAt,
        ...own.map(({ latestRun }) => latestRun?.startedAt ?? latestRun?.queuedAt),
      ]
        .filter((at) => at !== undefined)
        .sort()
        .at(-1)
      return {
        id,
        folder,
        keywords: [type, ...syncIds, ...webhooks.map((webhook) => webhook.id)],
        icon: { key: type, mark: <ConnectorIcon type={type} size="sm" /> },
        failing: problem !== undefined,
        problem,
        lastRanAt,
        figures: [
          numbers.count(syncIds.length),
          lastRanAt && age(now - new Date(lastRanAt).getTime(), locale),
        ],
        brief: messages.connectors.syncCount(syncIds.length),
        never: syncIds.length === 0 ? messages.connectors.noSyncsTitle : definitions.neverRun,
        panel: (
          <ConnectorPanel
            connector={connector}
            syncs={own}
            signedOut={signedOut}
            syncDay={syncDay}
            webhookDay={webhookDay}
          />
        ),
      }
    })

  return (
    <DefinitionList
      page="connectors"
      kind="connector"
      title={messages.connectors.title}
      columns={[messages.connectors.columns.syncs, messages.connectors.columns.lastRun]}
      items={items}
      error={connectorsQuery.error ?? syncsQuery.error}
      day={day}
      empty={{
        icon: Cable,
        title: messages.connectors.emptyTitle,
        description: messages.connectors.emptyDescription,
      }}
    />
  )
}

/** What a webhook's runs are listed under. */
function webhookRunId(connectorId: string, webhookId: string): string {
  return `${connectorId}/${webhookId}`
}

function ConnectorPanel({
  connector: { id, type, webhooks },
  syncs,
  signedOut,
  syncDay,
  webhookDay,
}: {
  readonly connector: ListConnectorsResponse[number]
  readonly syncs: ListSyncsResponse
  /** How many of its accounts signed out. */
  readonly signedOut: number
  readonly syncDay: RunDay
  readonly webhookDay: RunDay
}) {
  const messages = useDataMessages()
  const { open } = useDefinitionMessages()
  const numbers = useNumbers()
  const webhookDays = webhooks.map((webhook) => webhookDay.byId.get(webhookRunId(id, webhook.id)))
  const deliveries = useQuery({
    ...listWebhookRunsOptions({
      query: { connectorId: id, limit: PANEL_RUNS, order: "desc" },
    }),
    enabled: webhooks.length > 0,
    retry: false,
    refetchInterval: pollRuns,
  })
  // Its syncs run on the same accounts, but may not all have run on each.
  const accounts = Math.max(0, ...syncs.map((sync) => sync.accounts?.total ?? 0))

  return (
    <DefinitionPanel
      open={{ label: open.connector, href: connectorHref(id) }}
      facts={[
        {
          label: messages.connectors.type,
          value: <span className="font-mono text-xs">{type}</span>,
        },
        ...(accounts > 0
          ? [
              {
                label: messages.connectors.accountsTitle,
                value: (
                  <>
                    {numbers.count(accounts)}
                    {signedOut > 0 ? (
                      <span className="block text-red-600 dark:text-red-400">
                        {messages.syncs.needReconnecting(signedOut)}
                      </span>
                    ) : null}
                  </>
                ),
              },
            ]
          : []),
      ]}
    >
      {syncs.length > 0 ? (
        <ConsolePanelSection title={messages.connectors.syncsTitle}>
          <ul className="-mx-2">
            {syncs.map((sync) => (
              <PanelDefinition
                key={sync.id}
                id={sync.id}
                href={syncHref(sync.id)}
                day={syncDay.byId.get(sync.id)}
                failing={isSyncFailing(sync, syncDay.byId.get(sync.id))}
                problem={accountsProblem(sync.accounts, messages)}
              />
            ))}
          </ul>
        </ConsolePanelSection>
      ) : null}
      {webhooks.length > 0 ? (
        <>
          <ConsolePanelSection title={messages.connectors.webhooksTitle}>
            <ul className="-mx-2">
              {webhooks.map((webhook, index) => (
                <PanelDefinition key={webhook.id} id={webhook.id} day={webhookDays[index]} />
              ))}
            </ul>
          </ConsolePanelSection>
          <ConsolePanelSection title={messages.connectors.deliveriesTitle}>
            {deliveries.data?.runs.length === 0 ? (
              <PanelNote>{messages.connectors.deliveriesEmptyTitle}</PanelNote>
            ) : (
              <LatestRuns
                page={deliveries.data}
                error={deliveries.error}
                total={webhookDays.reduce((total, day) => total + (day?.total ?? 0), 0)}
                name={webhooks.length > 1 ? (run) => run.webhookId : undefined}
              />
            )}
          </ConsolePanelSection>
        </>
      ) : null}
    </DefinitionPanel>
  )
}

/** One connector: its syncs, and its webhooks and their deliveries. */
export function ConsoleConnectorPage() {
  const messages = useDataMessages()
  const format = useFormat()
  const numbers = useNumbers()
  const connectorId = useParams().connectorId ?? ""
  const connectorQuery = useQuery({
    ...getConnectorOptions({ path: { connectorId } }),
    retry: false,
  })
  const syncsQuery = useQuery({ ...listSyncsOptions(), retry: false })
  const connector = connectorQuery.data
  const webhooks = connector?.webhooks ?? []
  const runsQuery = useQuery({
    ...listWebhookRunsOptions({ query: { connectorId, limit: "20", order: "desc" } }),
    retry: false,
    enabled: webhooks.length > 0,
    refetchInterval: (query) =>
      query.state.data?.runs.some((run) => run.status === "running") ? 3000 : false,
  })
  const syncs = (syncsQuery.data ?? []).filter((sync) => sync.connector.id === connectorId)
  const apiUrl = (client.getConfig().baseUrl ?? window.location.origin).replace(/\/$/, "")
  const back = folderBack(
    { href: "/console/connectors", label: messages.connectors.title },
    connector?.folder
  )

  if (!connector) {
    return (
      <DetailFallback
        section="console"
        page="connectors"
        back={back}
        name={humanize(connectorId)}
        id={connectorId}
        icon={Cable}
        error={connectorQuery.error}
        loading={{
          icon: <SkeletonBlock className="size-12 rounded-xl" />,
          meta: <MetaSkeleton pill={false} />,
          children: (
            <PageSection
              title={messages.connectors.syncsTitle}
              description={messages.connectors.syncsDescription}
            >
              <Panel>
                <SyncsSkeleton />
              </Panel>
            </PageSection>
          ),
        }}
      />
    )
  }

  return (
    <SectionPage
      section="console"
      page="connectors"
      back={back}
      icon={<ConnectorIcon type={connector.type} size="lg" />}
      title={humanize(connector.id)}
      meta={
        <>
          <span className="font-mono text-xs">{connector.type}</span>
          {connector.connection ? (
            <>
              <MetaDot />
              <span>{messages.connectors.oauth}</span>
            </>
          ) : null}
        </>
      }
    >
      <PageSection
        title={messages.connectors.syncsTitle}
        description={messages.connectors.syncsDescription}
      >
        <Panel>
          {syncsQuery.isPending ? (
            <SyncsSkeleton />
          ) : syncsQuery.isError ? (
            <PanelEmpty
              tone="error"
              icon={RefreshCw}
              title={messages.connectors.syncsTitle}
              description={apiErrorMessage(syncsQuery.error, messages.common.loadFailed)}
            />
          ) : syncs.length === 0 ? (
            <PanelEmpty
              icon={RefreshCw}
              title={messages.connectors.noSyncsTitle}
              description={messages.connectors.noSyncsDescription}
            />
          ) : (
            syncs.map((sync) => (
              <PanelRow
                key={sync.id}
                href={syncHref(sync.id)}
                leading={<IconTile icon={RefreshCw} />}
                title={<span className="truncate">{humanize(sync.id)}</span>}
                meta={
                  <>
                    <span>{messages.common.writes(sync.target.dataset.id)}</span>
                    <SyncTimeMeta sync={sync} />
                  </>
                }
                trailing={<SyncStatusPill sync={sync} />}
              />
            ))
          )}
        </Panel>
      </PageSection>

      {connector.connection && syncs.length > 0 ? (
        <ConnectorAccountsSection connectorId={connector.id} syncs={syncs} />
      ) : null}

      {webhooks.length > 0 ? (
        <>
          <PageSection
            title={messages.connectors.webhooksTitle}
            description={messages.connectors.webhooksDescription}
          >
            <Panel>
              {webhooks.map((webhook) => (
                <PanelRow
                  key={webhook.id}
                  leading={<IconTile icon={Webhook} />}
                  title={
                    <>
                      <span className="truncate">{humanize(webhook.id)}</span>
                      <Pill tone={webhook.hasVerify ? "ok" : "warn"}>
                        {webhook.hasVerify
                          ? messages.connectors.verified
                          : messages.connectors.unverified}
                      </Pill>
                    </>
                  }
                  meta={
                    <>
                      <code className="truncate font-mono text-xs">
                        {webhook.method} {apiUrl}
                        {webhook.route}
                      </code>
                      <MetaDot />
                      <span>{messages.connectors.bodyFormat[webhook.bodyFormat]}</span>
                      {webhook.hasIdempotency ? (
                        <>
                          <MetaDot />
                          <span>{messages.connectors.idempotent}</span>
                        </>
                      ) : null}
                    </>
                  }
                  trailing={<CopyButton value={`${apiUrl}${webhook.route}`} />}
                />
              ))}
            </Panel>
          </PageSection>

          <PageSection
            title={messages.connectors.deliveriesTitle}
            description={messages.connectors.deliveriesDescription}
          >
            <Panel>
              {runsQuery.isPending ? (
                <PanelSkeleton rows={3} leading="none" trailing={<TrailingSkeleton />} />
              ) : runsQuery.isError ? (
                isUnrecorded(runsQuery.error) ? (
                  <UnrecordedHistory what={messages.connectors.deliveryWhat} />
                ) : (
                  <PanelEmpty
                    tone="error"
                    icon={Webhook}
                    title={messages.connectors.deliveriesTitle}
                    description={apiErrorMessage(runsQuery.error, messages.common.loadFailed)}
                  />
                )
              ) : runsQuery.data.runs.length === 0 ? (
                <PanelEmpty
                  icon={Webhook}
                  title={messages.connectors.deliveriesEmptyTitle}
                  description={messages.connectors.deliveriesEmptyDescription}
                />
              ) : (
                runsQuery.data.runs.map((run) => (
                  <PanelRow
                    key={run.id}
                    title={
                      <span className="truncate">
                        {format.dateTime(run.startedAt)}
                        <span className="ml-2 font-normal text-muted-foreground">
                          {humanize(run.webhookId)}
                        </span>
                      </span>
                    }
                    meta={
                      <>
                        {run.responseStatus !== undefined ? (
                          <>
                            <span className="tabular-nums">
                              {messages.connectors.responded(run.responseStatus)}
                            </span>
                            <MetaDot />
                          </>
                        ) : null}
                        <span className="tabular-nums">
                          {messages.connectors.bytes(numbers.bytes(run.requestBodyBytes))}
                        </span>
                        {run.finishedAt ? (
                          <>
                            <MetaDot />
                            <span className="tabular-nums">
                              {formatDuration(run.startedAt, run.finishedAt)}
                            </span>
                          </>
                        ) : null}
                      </>
                    }
                    trailing={<RunStatusPill status={run.status} />}
                  >
                    {run.error ? <FailureSummary failure={run.error} compact /> : null}
                  </PanelRow>
                ))
              )}
            </Panel>
          </PageSection>
        </>
      ) : null}
    </SectionPage>
  )
}

/** A connector's syncs while they load, each ending in its latest run's status. */
function SyncsSkeleton() {
  return <PanelSkeleton rows={2} interactive trailing={<TrailingSkeleton />} />
}
