import { Button } from "@sixb/ui/components"
import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { createContext, type ReactNode, useContext } from "react"
import { Link } from "react-router-dom"
import {
  ConsolePanel,
  ConsolePanelFact,
  ConsolePanelFacts,
  ConsolePanelId,
  ConsolePanelSection,
} from "../../../shell/console-panel"
import {
  apiErrorMessage,
  FailureSummary,
  formatDuration,
  humanize,
  isUnrecorded,
  SkeletonText,
  useNumbers,
  useRunStatusLabels,
  useSectionUiMessages,
} from "../../section-ui"
import type { LogKind } from "../run-logs/lines"
import { LatestLogs } from "../run-logs/one-run"
import { type CancellableKind, CancelRunButton, isCancellable } from "./cancel-run"
import { clockTime, Elapsed, formatSpan } from "./clock"
import { useDefinitionMessages } from "./messages"
import {
  DAY_MS,
  DAY_REFRESH_MS,
  type DefinitionDay,
  type DefinitionState,
  definitionState,
} from "./run-day"
import { useRunFailure } from "./run-failure"

/** The row a panel is open on, from its list. */
interface OpenDefinition {
  readonly id: string
  /** What the list calls it. */
  readonly name: string
  readonly problem?: string
  readonly day: DefinitionDay | undefined
  readonly state: DefinitionState
  readonly now: number
  readonly behindMs: number
  readonly close: () => void
}

export const OpenDefinitionContext = createContext<OpenDefinition | null>(null)

export function useOpenDefinition(): OpenDefinition {
  const open = useContext(OpenDefinitionContext)
  if (!open) throw new Error("[SixbApp] A DefinitionPanel belongs in a DefinitionList.")
  return open
}

interface PanelRun {
  readonly id: string
  readonly status: string
  readonly queuedAt?: string
  readonly startedAt?: string
  readonly finishedAt?: string
  readonly error?: { readonly code: string; readonly message: string }
}

interface RunsPage<TRun extends PanelRun = PanelRun> {
  readonly runs: readonly TRun[]
}

interface DefinitionPanelProps {
  /** Its own page, for what has one. */
  readonly open?: { readonly label: string; readonly href: string }
  /** What starts it. Cancelling takes its place while a run is under way. */
  readonly action?: ReactNode
  /** Its runs can go on side by side, so what starts it stays while one is under way. */
  readonly overlaps?: boolean
  readonly facts: readonly { readonly label: string; readonly value: ReactNode }[]
  /** Its latest runs, `PANEL_RUNS` of them, newest first. Left out for what neither runs nor is written by a run. */
  readonly runs?: { readonly data: RunsPage | undefined; readonly error: unknown }
  /** Where one of its runs has a page. */
  readonly runHref?: (runId: string) => string
  /** The kind its runs log as. */
  readonly logs?: LogKind
  /** Set when the reader may cancel its runs. */
  readonly cancels?: CancellableKind
  /** Between its facts and its runs, such as where it sits. */
  readonly children?: ReactNode
}

/** How many runs a panel shows. */
export const PANEL_RUNS = "8"

/** Live updates refresh the kinds that have them; polling follows a run to its end on the others. */
export function pollRuns(query: { readonly state: { readonly data?: RunsPage } }): number {
  return query.state.data?.runs.some(({ status }) => isCancellable(status)) ? 5000 : DAY_REFRESH_MS
}

/** One definition beside its list: what is wrong, when it runs, and how its latest runs went. */
export function DefinitionPanel({
  open,
  action,
  overlaps = false,
  facts,
  runs,
  runHref,
  logs,
  cancels,
  children,
}: DefinitionPanelProps) {
  const messages = useDefinitionMessages()
  const locale = useLocale()
  const { id, name, problem, day, state, now, behindMs, close } = useOpenDefinition()
  const latest = runs?.data?.runs ?? []
  const { active } = state
  const lastSuccess = state.failing
    ? latest.find((run) => run.status === "succeeded")?.finishedAt
    : undefined
  const underWay = cancels ? latest.filter(({ status }) => isCancellable(status)) : []
  // Several are each cancelled on their own row.
  const onlyRun = underWay.length === 1 ? underWay[0] : undefined
  const logged = latest.find((run) => run.startedAt)

  return (
    <ConsolePanel label={humanize(name)} onClose={close}>
      <header>
        <h2 className="pr-10 text-lg leading-7 font-semibold tracking-[-0.015em] break-words">
          {humanize(name)}
        </h2>
        <ConsolePanelId id={id} />
        <div className="mt-3 flex flex-wrap gap-2 max-md:*:flex-1 max-md:[&_[data-slot=button]]:h-10 max-md:[&_[data-slot=button]]:w-full">
          {onlyRun && !overlaps ? null : action}
          {cancels && onlyRun ? (
            <CancelRunButton kind={cancels} runId={onlyRun.id} name={id} />
          ) : null}
          {open ? (
            <Button asChild variant="outline" size="sm">
              <Link to={open.href}>{open.label}</Link>
            </Button>
          ) : null}
        </div>
      </header>

      {runs && state.failing ? (
        <Failing
          run={latest.find((run) => run.status === "failed")}
          logs={logs}
          problem={problem}
          since={state.failing.since}
          inARow={day?.failing?.inARow}
        />
      ) : null}

      <ConsolePanelFacts>
        {runs && active ? (
          <ConsolePanelFact
            label={active.status === "running" ? messages.running : messages.waiting}
          >
            <span
              className={cn(
                active.status === "running" && "text-blue-600 dark:text-blue-400",
                active.late && "text-amber-700 dark:text-amber-400"
              )}
            >
              <Elapsed since={active.since} behindMs={behindMs} />
            </span>
          </ConsolePanelFact>
        ) : null}
        {runs && day?.usualMs !== undefined ? (
          <ConsolePanelFact label={messages.usualLabel}>{formatSpan(day.usualMs)}</ConsolePanelFact>
        ) : null}
        {lastSuccess ? (
          <ConsolePanelFact label={messages.lastSuccess}>
            {clockTime(new Date(lastSuccess), now, locale)}
          </ConsolePanelFact>
        ) : null}
        {facts.map(({ label, value }) => (
          <ConsolePanelFact key={label} label={label}>
            {value}
          </ConsolePanelFact>
        ))}
      </ConsolePanelFacts>

      {children}

      {runs ? (
        <ConsolePanelSection title={messages.latestRuns}>
          <LatestRuns
            page={runs.data}
            error={runs.error}
            total={day?.total}
            href={runHref}
            cancel={
              // One run has its button at the top.
              cancels && !onlyRun
                ? (runId) => <CancelRunButton compact kind={cancels} runId={runId} name={id} />
                : undefined
            }
          />
        </ConsolePanelSection>
      ) : null}

      {logs && logged ? <LatestLogs key={logged.id} kind={logs} runId={logged.id} /> : null}
    </ConsolePanel>
  )
}

/** Why it fails, and since when. */
function Failing({
  run,
  logs,
  problem,
  since,
  inARow = 1,
}: {
  readonly run: PanelRun | undefined
  readonly logs: LogKind | undefined
  readonly problem: string | undefined
  readonly since: Date | undefined
  readonly inARow: number | undefined
}) {
  const messages = useDefinitionMessages()
  const locale = useLocale()
  const { now } = useOpenDefinition()
  const from = since && clockTime(since, now, locale)
  const spell = from && (inARow > 1 ? messages.inARow(inARow, from) : messages.since(from))
  const failure = run?.error
  const said = useRunFailure(logs, run?.id)

  return (
    <div className="rounded-xl bg-red-500/[0.08] px-3.5 py-3 text-[0.8125rem] leading-5">
      <p className="line-clamp-6 break-words text-red-700 dark:text-red-400">
        {said.pending
          ? messages.failing
          : (said.message ?? failure?.message ?? problem ?? messages.failing)}
      </p>
      <div className="flex flex-wrap items-baseline gap-x-3 text-muted-foreground">
        {failure && problem ? <span>{problem}</span> : null}
        {spell ? <span>{spell}</span> : null}
        {failure ? <FailureSummary failure={failure} detailsOnly /> : null}
      </div>
    </div>
  )
}

export function LatestRuns<TRun extends PanelRun>({
  page,
  error,
  total,
  name,
  href,
  cancel,
}: {
  readonly page: RunsPage<TRun> | undefined
  readonly error: unknown
  /** How many ran in the last 24 hours. */
  readonly total: number | undefined
  /** What ran, when these are of several definitions. */
  readonly name?: (run: TRun) => string
  readonly href?: (runId: string) => string
  /** What cancels one that has not ended, at the end of its row. */
  readonly cancel?: (runId: string) => ReactNode
}) {
  const messages = useDefinitionMessages()
  const { unrecorded } = useSectionUiMessages()
  const statusLabels: Record<string, string> = useRunStatusLabels()
  const numbers = useNumbers()
  const locale = useLocale()
  const { now, behindMs } = useOpenDefinition()

  if (!page) {
    if (!error) return <RunsSkeleton />
    return (
      <PanelNote>
        {isUnrecorded(error)
          ? unrecorded.title(messages.runs)
          : apiErrorMessage(error, messages.runsUnavailable)}
      </PanelNote>
    )
  }
  if (page.runs.length === 0) return <PanelNote>{messages.neverRun}</PanelNote>

  const inDay = page.runs.filter((run) => now - beganAt(run).getTime() < DAY_MS).length
  const more = inDay === page.runs.length ? (total ?? 0) - inDay : 0
  return (
    <>
      <ul className="-mx-2">
        {page.runs.map((run) => {
          const began = beganAt(run)
          const row = (
            <>
              <i aria-hidden className={cn("size-[7px] rounded-full", dotClass(run.status))} />
              <span className="truncate tabular-nums">
                {clockTime(began, now, locale)}
                {name ? (
                  <span className="ml-2 font-mono text-xs text-muted-foreground">{name(run)}</span>
                ) : null}
              </span>
              <span className="text-muted-foreground">
                {statusLabels[run.status] ?? run.status}
              </span>
              <span className="text-right text-muted-foreground tabular-nums">
                {run.finishedAt ? (
                  formatDuration(run.startedAt, run.finishedAt)
                ) : run.status === "running" ? (
                  <Elapsed since={began} behindMs={behindMs} />
                ) : null}
              </span>
            </>
          )
          const rowClass =
            "grid h-8 grid-cols-[7px_minmax(0,1fr)_auto_4rem] items-center gap-x-3 rounded-md px-2 text-[0.8125rem] max-md:h-10"
          return (
            <li
              key={run.id}
              className={cn(cancel && "flex items-center *:first:min-w-0 *:first:flex-1")}
            >
              {href ? (
                <Link
                  to={href(run.id)}
                  className={cn(
                    rowClass,
                    "outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring"
                  )}
                >
                  {row}
                </Link>
              ) : (
                <div className={rowClass}>{row}</div>
              )}
              {cancel ? (
                <span className="w-8 shrink-0">
                  {isCancellable(run.status) ? cancel(run.id) : null}
                </span>
              ) : null}
            </li>
          )
        })}
      </ul>
      {more > 0 ? <PanelNote>{messages.moreInDay(more, numbers.count(more))}</PanelNote> : null}
    </>
  )
}

/** Another definition on a panel, such as a sync on its connector's, with a word when it needs one. */
export function PanelDefinition({
  id,
  href,
  kind,
  day,
  failing = day?.failing !== undefined,
  problem,
}: {
  readonly id: string
  /** Its own page, for what has one. */
  readonly href?: string
  /** What it is, on a panel of several kinds. */
  readonly kind?: string
  readonly day: DefinitionDay | undefined
  /** When its day alone does not say. */
  readonly failing?: boolean
  readonly problem?: string
}) {
  const messages = useDefinitionMessages()
  const { now } = useOpenDefinition()
  const state = definitionState(day, failing, now)
  const [dot, word] = state.failing
    ? ["bg-red-600 dark:bg-red-400", problem ?? messages.failing]
    : state.active?.status === "running"
      ? ["bg-blue-500 motion-safe:animate-pulse dark:bg-blue-400", messages.running]
      : ["bg-foreground/35", undefined]
  const rowClass = cn(
    "grid h-8 items-center gap-x-3 rounded-md px-2 text-[0.8125rem] max-md:h-10",
    kind ? "grid-cols-[7px_4rem_minmax(0,1fr)_auto]" : "grid-cols-[7px_minmax(0,1fr)_auto]"
  )
  const row = (
    <>
      <i aria-hidden className={cn("size-[7px] rounded-full", dot)} />
      {kind ? <span className="truncate text-xs text-muted-foreground">{kind}</span> : null}
      <span className="truncate font-mono text-xs">{id}</span>
      {word ? (
        <span
          className={cn(
            "text-xs",
            state.failing ? "text-red-600 dark:text-red-400" : "text-blue-600 dark:text-blue-400"
          )}
        >
          {word}
        </span>
      ) : null}
    </>
  )

  return (
    <li>
      {href ? (
        <Link
          to={href}
          title={id}
          className={cn(
            rowClass,
            "outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring"
          )}
        >
          {row}
        </Link>
      ) : (
        <div title={id} className={rowClass}>
          {row}
        </div>
      )}
    </li>
  )
}

export function PanelNote({ children }: { readonly children: ReactNode }) {
  return <p className="mt-1 text-[0.8125rem] leading-5 text-muted-foreground">{children}</p>
}

function RunsSkeleton() {
  return (
    <div aria-hidden>
      {["w-16", "w-14", "w-16"].map((width, index) => (
        <div key={`${width}${index}`} className="flex h-8 items-center justify-between">
          <SkeletonText className={cn("ml-5 h-2.5", width)} />
          <SkeletonText className="h-2.5 w-8" />
        </div>
      ))}
    </div>
  )
}

function dotClass(status: string): string {
  if (status === "failed") return "bg-red-600 dark:bg-red-400"
  if (status === "running") return "bg-blue-500 motion-safe:animate-pulse dark:bg-blue-400"
  return status === "succeeded" ? "bg-foreground/35" : "bg-foreground/15"
}

function beganAt(run: PanelRun): Date {
  return new Date(run.startedAt ?? run.queuedAt ?? 0)
}
