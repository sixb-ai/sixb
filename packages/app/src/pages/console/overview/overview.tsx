import type { ListActiveRunsResponse } from "@sixb/client"
import {
  listActionsOptions,
  listActiveRunsOptions,
  listConnectorsOptions,
  listPipelinesOptions,
  listProjectionsOptions,
  listSyncsOptions,
  listWorkflowsOptions,
} from "@sixb/client/hooks"
import { Button } from "@sixb/ui/components"
import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { type ReactNode, useState } from "react"
import { Link } from "react-router-dom"
import { connectorHref, workflowRunHref } from "../../routes"
import { SectionPage } from "../../section-page"
import { SkeletonText, useNumbers, useRunStatusLabels, Warning } from "../../section-ui"
import { usePipelineLiveUpdates, useSyncLiveUpdates } from "../data/live-updates"
import { useDataMessages } from "../data/messages"
import { PipelinePanel, RunPipelineButton } from "../data/pipelines"
import { ProjectionPanel } from "../data/projections"
import { SyncButton } from "../data/sync-button"
import { accountsProblem, SyncPanel } from "../data/syncs"
import { type CancellableKind, CancelRunButton } from "../definitions/cancel-run"
import { clockTime, Elapsed, formatSpan, useNow } from "../definitions/clock"
import { DayAxis, DayLines } from "../definitions/day-timeline"
import { OpenDefinitionContext } from "../definitions/definition-panel"
import {
  type ConnectorFaults,
  connectorsAtFault,
  isFailing,
  isSyncAtFault,
} from "../definitions/failing"
import { useDefinitionMessages } from "../definitions/messages"
import { type OpenPanel, useOpenPanel, useRowKeys } from "../definitions/open-panel"
import {
  DAY_REFRESH_MS,
  type DefinitionDay,
  type DefinitionState,
  definitionState,
  isLate,
  type RunDay,
  type RunKind,
  useRunDay,
} from "../definitions/run-day"
import { useRunFailure } from "../definitions/run-failure"
import { rowAlone } from "../definitions/tree"
import { LateEvents } from "../late-events"
import { useWorkflowLiveUpdates } from "../ontology/hooks/workflow-live-updates"
import { WorkflowPanel } from "../ontology/workflows"
import { DayBars, dayBars } from "./day-bars"
import { useOverviewMessages } from "./messages"

type ActiveRun = ListActiveRunsResponse["runs"][number]
/** What has a panel. An action's failures are answers to whoever asked, and a webhook has no list. */
type WatchedKind = Exclude<RunKind, "action" | "webhook">

/** A definition as the page names it, with how it is doing. */
interface Watched {
  readonly key: string
  readonly id: string
  readonly kind: WatchedKind
  readonly name: string
  readonly within?: string
  readonly day: DefinitionDay | undefined
  readonly state: DefinitionState
  readonly problem?: string
  readonly latestRun: {
    readonly id: string
    readonly status: string
    readonly startedAt?: string
    readonly queuedAt?: string
    readonly error?: { readonly message: string }
  } | null
  readonly action?: ReactNode
  readonly panel: ReactNode
}

const ACTIVE_EVERY_MS = 5000
/** How many rows a section shows before the rest of them are asked for. */
const SHOWN = 8

/** Console › Overview: what is wrong, what runs now, and how the last 24 hours went. */
export function ConsoleOverviewPage() {
  const messages = useOverviewMessages()
  const definitionMessages = useDefinitionMessages()
  const { openId, close, rowProps } = useOpenPanel()
  const days = useDays()
  const { behindMs } = days.sync
  const now = useNow() + behindMs
  const { watched, connectors, pending, incomplete } = useWatched(days, now)
  const active = useQuery({
    ...listActiveRunsOptions(),
    retry: false,
    refetchInterval: ACTIVE_EVERY_MS,
  })
  const opened = watched.find(({ key }) => key === openId)
  useRowKeys(opened !== undefined)

  const failing = watched
    .filter(({ state }) => state.failing)
    .sort((a, b) => failingSince(b) - failingSince(a))
  const late = watched.filter(({ state }) => state.active?.late && !state.failing)
  const attention = [
    ...failing.map((item) => (
      <FailingRow key={item.key} item={item} now={now} rowProps={rowProps} />
    )),
    ...late.map((item) => (
      <LateRow key={item.key} item={item} behindMs={behindMs} rowProps={rowProps} />
    )),
    ...connectors.map((connector) => <ConnectorRow key={connector.id} {...connector} />),
  ]
  const runs = active.data?.runs ?? []

  return (
    <SectionPage section="console" page="overview" title={messages.title} width="wide">
      <div className="@container/overview flex flex-col gap-9">
        <LateEvents />

        <Section title={messages.attention} count={pending ? 0 : attention.length}>
          {incomplete ? <Warning>{messages.incomplete}</Warning> : null}
          {pending ? (
            <RowsSkeleton />
          ) : incomplete && attention.length === 0 ? null : (
            <Rows empty={definitionMessages.nothingFailing}>{attention}</Rows>
          )}
        </Section>

        <Section
          title={definitionMessages.running}
          count={runs.filter((run) => run.status === "running").length}
        >
          {active.isPending ? (
            <RowsSkeleton />
          ) : active.isError && !active.data ? (
            <Warning>{messages.unavailable}</Warning>
          ) : (
            <Rows empty={definitionMessages.nothingRunning} total={active.data?.total}>
              {runs.map((run) => (
                <RunningRow
                  key={`${run.kind}:${run.id}`}
                  run={run}
                  item={watched.find(({ key }) => key === `${run.kind}:${run.definitionId}`)}
                  behindMs={behindMs}
                  now={now}
                  rowProps={rowProps}
                />
              ))}
            </Rows>
          )}
        </Section>

        {/* The kinds that loaded are listed under it. */}
        {Object.values(days).some((day) => day.failed) ? (
          <Warning>{definitionMessages.dayUnavailable}</Warning>
        ) : null}
        {Object.values(days).every((day) => day.failed) ? null : <LastDay days={days} now={now} />}
      </div>
      {opened ? (
        <OpenDefinitionContext.Provider
          key={opened.key}
          value={{ ...opened, now, behindMs, close }}
        >
          {opened.panel}
        </OpenDefinitionContext.Provider>
      ) : null}
    </SectionPage>
  )
}

function useDays(): Record<RunKind, RunDay> {
  return {
    sync: useRunDay("sync"),
    pipeline: useRunDay("pipeline"),
    projection: useRunDay("projection"),
    workflow: useRunDay("workflow"),
    action: useRunDay("action"),
    webhook: useRunDay("webhook"),
  }
}

/** Every definition that runs on its own, and the connectors at fault. */
function useWatched(days: Record<RunKind, RunDay>, now: number) {
  const messages = useDataMessages()
  useSyncLiveUpdates()
  usePipelineLiveUpdates()
  useWorkflowLiveUpdates()
  const connectors = useQuery({ ...listConnectorsOptions(), retry: false })
  const syncs = useQuery({ ...listSyncsOptions(), retry: false })
  const pipelines = useQuery({ ...listPipelinesOptions(), retry: false })
  const projections = useQuery({
    ...listProjectionsOptions(),
    retry: false,
    // Its runs publish no events.
    refetchInterval: DAY_REFRESH_MS,
  })
  const workflows = useQuery({ ...listWorkflowsOptions(), retry: false })

  const watch = (
    kind: WatchedKind,
    definition: { id: string; folder?: string; latestRun: Watched["latestRun"] },
    fails: (day: DefinitionDay | undefined) => boolean,
    more: Pick<Watched, "panel" | "action" | "problem">
  ): Watched => {
    const { id, latestRun } = definition
    const day = days[kind].byId.get(id)
    const { name, within } = rowAlone(definition, kind)
    return {
      key: `${kind}:${id}`,
      id,
      kind,
      name,
      within,
      day,
      latestRun,
      state: definitionState(day, fails(day), now),
      ...more,
    }
  }

  const watched = [
    ...(syncs.data ?? []).map((sync) =>
      watch("sync", sync, (day) => isSyncAtFault(sync, day), {
        problem: accountsProblem(sync.accounts, messages),
        action: <SyncButton sync={sync.id} className="flex-wrap justify-end gap-y-1" />,
        panel: <SyncPanel sync={sync} />,
      })
    ),
    ...(pipelines.data ?? []).map((pipeline) =>
      watch("pipeline", pipeline, (day) => isFailing(pipeline, day), {
        action: <RunPipelineButton pipeline={pipeline} variant="outline" />,
        panel: <PipelinePanel pipeline={pipeline} />,
      })
    ),
    ...Object.values(projections.data ?? {})
      .flat()
      .map((projection) =>
        watch("projection", projection, (day) => isFailing(projection, day), {
          panel: <ProjectionPanel projection={projection} />,
        })
      ),
    ...(workflows.data ?? []).map((workflow) =>
      watch("workflow", workflow, (day) => isFailing(workflow, day), {
        panel: <WorkflowPanel workflow={workflow} />,
      })
    ),
  ]
  const lists = [connectors, syncs, pipelines, projections, workflows]
  return {
    watched,
    connectors: connectorsAtFault(connectors.data ?? [], syncs.data ?? [], days.webhook),
    pending: lists.some((list) => list.isPending),
    /** A list did not load, so what fails in it is not known. */
    incomplete: lists.some((list) => list.isError && !list.data),
  }
}

/** When it began to fail, as far as is known: its day says, or else its latest run. */
function failingSince({ state, latestRun }: Watched): number {
  const since = state.failing?.since ?? latestRun?.startedAt ?? latestRun?.queuedAt
  return since === undefined ? 0 : new Date(since).getTime()
}

type RowProps = OpenPanel["rowProps"]

function FailingRow({
  item,
  now,
  rowProps,
}: {
  readonly item: Watched
  readonly now: number
  readonly rowProps: RowProps
}) {
  const messages = useOverviewMessages()
  const { kinds, since } = useDefinitionMessages()
  const locale = useLocale()
  const time = clockTime(new Date(failingSince(item)), now, locale)
  // The latest run may be another since: one that runs again, or that someone cancelled.
  const failedRun = item.latestRun?.status === "failed" ? item.latestRun : undefined
  const failure = useRunFailure(item.kind, item.day?.failing?.runId ?? failedRun?.id)
  const inARow = item.day?.failing?.inARow ?? 1

  return (
    <Row
      tone="bad"
      kind={kinds[item.kind]}
      name={<DefinitionName item={item} rowProps={rowProps} />}
      message={
        failure.pending
          ? null
          : (failure.message ?? failedRun?.error?.message ?? item.problem ?? messages.lastRunFailed)
      }
      aside={inARow > 1 ? messages.inARow(inARow, time) : since(time)}
      action={item.action}
    />
  )
}

/** A run that has gone on for much longer than it usually takes. */
function LateRow({
  item,
  behindMs,
  rowProps,
}: {
  readonly item: Watched
  readonly behindMs: number
  readonly rowProps: RowProps
}) {
  const { kinds, running, usually } = useDefinitionMessages()
  const { active } = item.state
  if (!active) return null

  return (
    <Row
      tone="warn"
      kind={kinds[item.kind]}
      name={<DefinitionName item={item} rowProps={rowProps} />}
      message={active.usualMs === undefined ? null : usually(formatSpan(active.usualMs))}
      aside={
        <>
          {running} <Elapsed since={active.since} behindMs={behindMs} />
        </>
      }
    />
  )
}

function ConnectorRow({ id, signedOut, failingWebhooks }: ConnectorFaults) {
  const messages = useOverviewMessages()
  const { kinds } = useDefinitionMessages()
  const { connectors, syncButton } = useDataMessages()
  return (
    <Row
      tone="warn"
      kind={kinds.connector}
      name={
        <Link to={connectorHref(id)} className={nameLinkClass}>
          {id}
        </Link>
      }
      message={
        signedOut > 0
          ? syncButton.accountsNeedReconnecting(signedOut)
          : connectors.failingWebhooks(failingWebhooks)
      }
      action={
        <Button asChild variant="outline" size="sm">
          <Link to={connectorHref(id)}>{messages.open}</Link>
        </Button>
      }
    />
  )
}

function RunningRow({
  run,
  item,
  behindMs,
  now,
  rowProps,
}: {
  readonly run: ActiveRun
  /** Undefined for a webhook, and for what a deploy removed. */
  readonly item: Watched | undefined
  readonly behindMs: number
  readonly now: number
  readonly rowProps: RowProps
}) {
  const messages = useOverviewMessages()
  const { kinds } = useDefinitionMessages()
  const statusLabels = useRunStatusLabels()
  const numbers = useNumbers()
  const since = new Date(run.startedAt)
  const usualMs = run.status === "running" ? item?.day?.usualMs : undefined
  const late = isLate(now - since.getTime(), usualMs)
  const href =
    run.kind === "workflow"
      ? workflowRunHref(run.id)
      : run.kind === "webhook"
        ? connectorHref(run.definitionId.split("/")[0] ?? "")
        : undefined

  return (
    <Row
      tone={run.status === "running" ? (late ? "warn" : "live") : "quiet"}
      kind={kinds[run.kind]}
      name={
        item ? (
          <DefinitionName item={item} rowProps={rowProps} />
        ) : href ? (
          <Link to={href} className={nameLinkClass}>
            {run.definitionId}
          </Link>
        ) : (
          run.definitionId
        )
      }
      message={
        run.step
          ? messages.step(run.step.number, run.step.total)
          : run.rowsRead !== undefined
            ? messages.rowsRead(run.rowsRead, numbers.count(run.rowsRead))
            : null
      }
      aside={
        <>
          {run.status === "running" ? null : `${statusLabels[run.status]} `}
          <span className={cn(run.status === "running" && "font-medium text-foreground")}>
            <Elapsed since={since} behindMs={behindMs} />
          </span>
          {usualMs === undefined ? null : (
            <span className="@max-[52rem]/overview:hidden">
              {" "}
              {messages.ofAbout(formatSpan(usualMs))}
            </span>
          )}
        </>
      }
      action={
        <span className="flex w-full items-center justify-end gap-2">
          {usualMs === undefined ? null : (
            <Progress since={since} usualMs={usualMs} behindMs={behindMs} />
          )}
          {run.canCancel && isCancellableKind(run.kind) ? (
            <CancelRunButton compact kind={run.kind} runId={run.id} name={run.definitionId} />
          ) : null}
        </span>
      }
    />
  )
}

function isCancellableKind(kind: RunKind): kind is CancellableKind {
  return kind !== "webhook" && kind !== "action"
}

/** How far a run is into the time it usually takes. It holds just short of the end past that. */
function Progress({
  since,
  usualMs,
  behindMs,
}: {
  readonly since: Date
  readonly usualMs: number
  readonly behindMs: number
}) {
  const elapsed = useNow(1000) + behindMs - since.getTime()
  const done = Math.min(0.96, Math.max(0.02, elapsed / usualMs))
  const late = isLate(elapsed, usualMs)
  return (
    <span aria-hidden className="block h-1 min-w-12 flex-1 overflow-hidden rounded-full bg-muted">
      <i
        style={{ width: `${done * 100}%` }}
        className={cn(
          "block h-full rounded-full transition-[width] duration-1000 ease-linear motion-reduce:transition-none",
          late ? "bg-amber-500 dark:bg-amber-400" : "bg-blue-600 dark:bg-blue-400"
        )}
      />
    </span>
  )
}

// The whole row opens what its name does; its button sits above that.
const nameLinkClass =
  "outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"

function DefinitionName({
  item,
  rowProps,
}: {
  readonly item: Watched
  readonly rowProps: RowProps
}) {
  return (
    <Link {...rowProps(item.key)} title={item.id} className={nameLinkClass}>
      {item.within ? <span className="text-muted-foreground">{item.within} / </span> : null}
      <span className="font-medium">{item.name}</span>
    </Link>
  )
}

const toneClass = {
  bad: "bg-red-600 dark:bg-red-400",
  warn: "bg-amber-500 dark:bg-amber-400",
  live: "bg-blue-500 motion-safe:animate-pulse dark:bg-blue-400",
  quiet: "bg-foreground/30",
}

/** One line on a wide page. On a narrow one the name, what it says, then its kind and time. */
function Row({
  tone,
  kind,
  name,
  message,
  aside,
  action,
}: {
  readonly tone: keyof typeof toneClass
  readonly kind: string
  readonly name: ReactNode
  readonly message: ReactNode
  readonly aside?: ReactNode
  readonly action?: ReactNode
}) {
  return (
    <li className="relative grid min-h-12 grid-cols-[7px_minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2.5 text-[0.8125rem] leading-5 hover:bg-foreground/[0.02] has-[[aria-current]]:bg-accent @min-[52rem]/overview:col-span-full @min-[52rem]/overview:grid-cols-subgrid @min-[52rem]/overview:gap-x-4 @min-[52rem]/overview:py-1.5">
      <i aria-hidden className={cn("size-[7px] rounded-full", toneClass[tone])} />
      <span className="col-start-2 min-w-0 truncate @min-[52rem]/overview:col-start-3 @min-[52rem]/overview:row-start-1">
        {name}
      </span>
      {message ? (
        <span
          title={typeof message === "string" ? message : undefined}
          className="col-start-2 row-start-2 line-clamp-2 min-w-0 break-words text-muted-foreground @min-[52rem]/overview:col-start-4 @min-[52rem]/overview:row-start-1 @min-[52rem]/overview:line-clamp-1"
        >
          {message}
        </span>
      ) : null}
      <span className="col-start-2 row-start-3 flex gap-2 text-xs text-muted-foreground @min-[52rem]/overview:contents @min-[52rem]/overview:text-[0.8125rem]">
        <span className="@min-[52rem]/overview:col-start-2 @min-[52rem]/overview:row-start-1">
          {kind}
        </span>
        <span className="tabular-nums @min-[52rem]/overview:col-start-5 @min-[52rem]/overview:row-start-1 @min-[52rem]/overview:text-right @min-[52rem]/overview:whitespace-nowrap">
          {aside}
        </span>
      </span>
      {action ? (
        <span className="relative col-start-3 row-span-3 row-start-1 flex min-w-16 justify-end @min-[52rem]/overview:col-start-6 @min-[52rem]/overview:row-span-1">
          {action}
        </span>
      ) : null}
    </li>
  )
}

function Section({
  title,
  count,
  children,
}: {
  readonly title: string
  readonly count: number
  readonly children: ReactNode
}) {
  const numbers = useNumbers()
  return (
    <section className="flex flex-col gap-2.5">
      <h2 className={headingClass}>
        {title}
        {count > 0 ? (
          <span className="ml-2 font-normal text-muted-foreground tabular-nums">
            {numbers.count(count)}
          </span>
        ) : null}
      </h2>
      {children}
    </section>
  )
}

const headingClass = "text-[0.9375rem] leading-6 font-semibold tracking-[-0.01em]"
const cardClass =
  "overflow-hidden rounded-xl border border-border bg-card shadow-[0_1px_2px_0_rgb(0_0_0/0.04)]"

/** `total` counts those past what the API lists. */
function Rows({
  empty,
  total,
  children,
}: {
  readonly empty: string
  readonly total?: number
  readonly children: readonly ReactNode[]
}) {
  const { more } = useDefinitionMessages()
  const [all, setAll] = useState(false)
  if (children.length === 0) {
    return (
      <p className={cn(cardClass, "px-4 py-3.5 text-[0.8125rem] leading-5 text-muted-foreground")}>
        {empty}
      </p>
    )
  }

  const shown = all ? children : children.slice(0, SHOWN)
  const rest = Math.max(total ?? 0, children.length) - shown.length
  return (
    <div className={cardClass}>
      <ul className="divide-y divide-border @min-[52rem]/overview:grid @min-[52rem]/overview:grid-cols-[auto_4.5rem_minmax(0,1fr)_minmax(0,1.2fr)_12.5rem_minmax(8rem,max-content)] @min-[52rem]/overview:gap-x-4">
        {shown}
      </ul>
      {rest > 0 ? (
        all ? (
          <p className={cn(moreClass, "text-muted-foreground")}>{more(rest)}</p>
        ) : (
          <button
            type="button"
            onClick={() => setAll(true)}
            className={cn(
              moreClass,
              "text-muted-foreground outline-none hover:bg-foreground/[0.02] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
            )}
          >
            {more(rest)}
          </button>
        )
      ) : null}
    </div>
  )
}

const moreClass = "w-full border-t border-border px-4 py-2.5 text-left text-[0.8125rem] leading-5"

function RowsSkeleton() {
  return (
    <div aria-hidden className={cn(cardClass, "flex h-12 items-center gap-4 px-4")}>
      <SkeletonText className="h-2.5 w-12" />
      <SkeletonText className="h-2.5 w-40" />
    </div>
  )
}

const listHrefs: Record<RunKind, string> = {
  sync: "/console/syncs",
  pipeline: "/console/pipelines",
  projection: "/console/projections",
  workflow: "/console/workflows",
  action: "/console/actions",
  // A webhook is on its connector's page.
  webhook: "/console/connectors",
}

const dayGridClass =
  "grid grid-cols-[minmax(0,1fr)_auto_3.5rem] items-center gap-x-4 px-4 @min-[40rem]/overview:grid-cols-[8.5rem_minmax(0,1fr)_3.5rem_3.5rem]"

/** One line for each kind of thing that runs, as busy as it was, on the day the lists share. */
function LastDay({ days, now }: { readonly days: Record<RunKind, RunDay>; readonly now: number }) {
  const messages = useOverviewMessages()
  const { lists, runs } = useDefinitionMessages()
  const numbers = useNumbers()
  const actions = useQuery({ ...listActionsOptions(), retry: false }).data
  const kinds = (Object.keys(listHrefs) as RunKind[]).flatMap((kind) => {
    const definitions = [...days[kind].byId.values()]
    // A kind a project has nothing of says nothing.
    if (days[kind].failed || (kind === "webhook" && definitions.length === 0)) return []
    if (kind === "action" && actions?.length === 0) return []
    return [
      {
        kind,
        pending: days[kind].pending,
        marks: definitions.flatMap((definition) => definition.marks),
        total: sum(definitions.map((definition) => definition.total)),
        failed: sum(definitions.map((definition) => definition.failed)),
      },
    ]
  })
  const busiest = Math.max(
    1,
    ...kinds.flatMap(({ marks }) => dayBars(marks, now).map((bar) => bar.runs + bar.active))
  )
  const figureClass = "text-right text-muted-foreground tabular-nums"

  return (
    <section className="flex flex-col gap-2">
      <div className="relative flex flex-col">
        <h2 className={headingClass}>{messages.day}</h2>
        <div
          aria-hidden
          className={cn(
            dayGridClass,
            // Beside the heading, over the columns below it.
            "h-6 border-x border-transparent text-xs text-muted-foreground @max-[40rem]/overview:mt-1 @min-[40rem]/overview:absolute @min-[40rem]/overview:inset-0"
          )}
        >
          <span className="@max-[40rem]/overview:hidden" />
          <span className="h-full @max-[40rem]/overview:col-span-full">
            <DayAxis now={now} at={undefined} />
          </span>
          <span className="text-right @max-[40rem]/overview:hidden">{runs}</span>
          <span className="text-right @max-[40rem]/overview:hidden">{messages.failed}</span>
        </div>
      </div>
      <div className={cn(cardClass, "relative")}>
        <div
          aria-hidden
          className={cn(
            dayGridClass,
            // Under a narrow page's names and figures they would only cross them.
            "pointer-events-none absolute inset-0 @max-[40rem]/overview:hidden"
          )}
        >
          <span />
          <span className="h-full">
            <DayLines now={now} at={undefined} />
          </span>
        </div>
        <ul className="relative py-1.5">
          {kinds.map(({ kind, pending, marks, total, failed }) => (
            <li key={kind}>
              <Link
                to={listHrefs[kind]}
                className={cn(
                  dayGridClass,
                  "gap-y-1.5 py-2 text-[0.8125rem] leading-5 outline-none hover:bg-foreground/[0.02] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                )}
              >
                <span className="truncate">{lists[kind]}</span>
                <DayBars
                  marks={marks}
                  now={now}
                  busiest={busiest}
                  className="@max-[40rem]/overview:order-last @max-[40rem]/overview:col-span-full"
                />
                <span className={figureClass}>
                  <span className="sr-only">{runs} </span>
                  {pending ? "–" : numbers.count(total)}
                </span>
                <span
                  className={cn(
                    figureClass,
                    failed > 0 && "font-medium text-red-600 dark:text-red-400"
                  )}
                >
                  <span className="sr-only">{messages.failed} </span>
                  {failed > 0 ? numbers.count(failed) : "–"}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </section>
  )
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}
