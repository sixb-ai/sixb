import { isSixbApiError } from "@sixb/client"
import { listActiveRunsOptions, useSixbLogs } from "@sixb/client/hooks"
import type { SixbLogLine } from "@sixb/client/logs"
import { Button } from "@sixb/ui/components"
import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { Fragment, type ReactNode, useMemo } from "react"
import { Link } from "react-router-dom"
import { ConsolePanel, ConsolePanelSection } from "../../../shell/console-panel"
import {
  actionRunHref,
  connectorHref,
  pipelineHref,
  projectionHref,
  syncHref,
  workflowRunHref,
} from "../../routes"
import { CopyButton, useFormat, useNumbers, useRunStatusLabels } from "../../section-ui"
import { clockTime, useNow } from "../definitions/clock"
import { useDefinitionMessages } from "../definitions/messages"
import type { OpenPanel } from "../definitions/open-panel"
import { DAY_MS, DAY_REFRESH_MS, dayPosition } from "../definitions/run-day"
import { isLogKind, logsOf, runLogs } from "./builders"
import { levelTextClass, LineTime, RunLabel } from "./line-row"
import { isRunFailure, lineError, lineFields, lineId, parseLineId, valueText } from "./lines"
import { linesAround, type LogPart } from "./log-window"
import { useLogMessages } from "./messages"
import type { RunName } from "./names"

/** How many of the last lines of its run a panel reads, and how many it shows around the open one. */
const RUN_LINES = 1000
const RUN_LINES_SHOWN = 60
/** The longest search the server takes. */
const LONGEST_SEARCH = 200
const ACTIVE_EVERY_MS = 10_000
const NOW_EVERY_MS = 30_000

export interface OpenLine {
  readonly line: SixbLogLine | undefined
  /** What its run wrote around it, oldest first. */
  readonly runPart: LogPart
  /** The address names a line the logs do not have, or no longer. */
  readonly missing: boolean
}

/** The line an address names, with what its run wrote around it. */
export function useOpenLine(openId: string | undefined, listed: readonly SixbLogLine[]): OpenLine {
  const address = parseLineId(openId)
  const kind = address && isLogKind(address.kind) ? address.kind : undefined
  const runId = address?.runId
  const builder = useMemo(() => runLogs(kind ?? "sync", runId ?? "-"), [kind, runId])
  const { lines, connected } = useSixbLogs(builder, {
    enabled: kind !== undefined,
    history: RUN_LINES,
    max: RUN_LINES,
  })
  const cursor = address?.cursor
  const isOpen = (line: SixbLogLine) => line.cursor === cursor
  const latest = lines.find(isOpen)
  const inList = listed.find(isOpen)

  // The run wrote on past what is read of its end, or the line is gone.
  const loaded = lines.length > 0 || connected
  const long = lines.length >= RUN_LINES
  const { data: around, error } = useQuery({
    queryKey: ["console-line", kind, runId, cursor],
    queryFn: () => linesAround(builder, cursor ?? "", RUN_LINES_SHOWN),
    enabled: kind !== undefined && loaded && !latest && (long || !inList),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  })
  const line = inList ?? latest ?? around?.lines.find(isOpen)
  const refused = isSixbApiError(error) && (error.status === 400 || error.status === 404)
  return {
    line,
    runPart:
      latest || !around
        ? { lines: latest ? lines : [], moreBefore: long, moreAfter: false }
        : around,
    missing: !line && (around !== undefined || refused),
  }
}

/** For the address of a line the logs no longer have, such as an old link. */
export function MissingLinePanel({ onClose }: { readonly onClose: () => void }) {
  const messages = useLogMessages()
  return (
    <ConsolePanel label={messages.missingTitle} onClose={onClose}>
      <header>
        <h2 className="pr-10 text-lg leading-7 font-semibold tracking-[-0.015em]">
          {messages.missingTitle}
        </h2>
        <p className="mt-1 text-[0.8125rem] leading-5 text-muted-foreground">{messages.missing}</p>
      </header>
    </ConsolePanel>
  )
}

/** One line in full: what it says, where it comes from, and what its run wrote around it. */
export function LinePanel({
  line,
  runPart,
  name,
  rowProps,
  onClose,
  onRunPage = false,
}: {
  readonly line: SixbLogLine
  readonly runPart: LogPart
  readonly name: RunName
  readonly rowProps: OpenPanel["rowProps"]
  readonly onClose: () => void
  /** Its page is open already, so nothing here leads there. */
  readonly onRunPage?: boolean
}) {
  const messages = useLogMessages()
  const locale = useLocale()
  const format = useFormat()
  useNow(NOW_EVERY_MS)
  const { run, stepId, phase, attempt } = line.context
  const { cursor: _cursor, ...record } = line
  const fields = Object.entries(lineFields(line))
  const error = lineError(line)
  const source = useSourceLink(run)
  const time = new Date(line.at).toLocaleTimeString(locale, {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  })
  const facts: readonly (readonly [string, string | number | undefined])[] = [
    [messages.time, `${time}, ${format.relative(line.at)}`],
    [messages.level, messages.levels[line.level]],
    [messages.step, stepId],
    [messages.phase, phase],
    [messages.attempt, attempt],
  ]

  return (
    <ConsolePanel label={line.message} onClose={onClose}>
      <header>
        <h2 className="pr-10 text-lg leading-7 tracking-[-0.015em] break-words">
          <RunLabel name={name} />
        </h2>
        <div className="flex min-w-0 items-center gap-1">
          <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={run.id}>
            {run.id}
          </span>
          <CopyButton value={run.id} compact />
        </div>
        <div className="mt-3 flex flex-wrap gap-2 max-md:*:h-10 max-md:*:flex-1">
          {source && !onRunPage ? (
            <Button asChild variant="outline" size="sm">
              <Link to={source.href}>{source.label}</Link>
            </Button>
          ) : null}
          <CopyButton
            value={JSON.stringify(record, null, 2)}
            label={messages.copyLine}
            variant="outline"
          />
        </div>
      </header>

      <div className="flex flex-col gap-5">
        <Message line={line} name={error?.name} code={error?.code} said={error?.message} />
        <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[0.8125rem] leading-5">
          {facts.map(([label, value]) =>
            value === undefined ? null : (
              <Fragment key={label}>
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="min-w-0 break-words">{value}</dd>
              </Fragment>
            )
          )}
        </dl>
      </div>

      {fields.length > 0 ? (
        <ConsolePanelSection title={messages.fields}>
          <dl className="flex flex-col gap-1.5 font-mono text-xs leading-5">
            {fields.map(([field, value]) => (
              <Field key={field} name={field} value={value} />
            ))}
          </dl>
        </ConsolePanelSection>
      ) : null}

      {error && error.stack.length > 0 ? (
        <ConsolePanelSection title={messages.stack}>
          <ol className="flex flex-col gap-1.5 font-mono text-xs leading-5">
            {error.stack.map(({ call, place, path }, index) => (
              <li key={`${index}:${path}`} className="flex justify-between gap-4">
                <span className="min-w-0 break-words">{call}</span>
                <span
                  title={path}
                  className="min-w-0 text-right [overflow-wrap:anywhere] text-muted-foreground"
                >
                  {place}
                </span>
              </li>
            ))}
          </ol>
        </ConsolePanelSection>
      ) : null}

      <SameMessage line={line} />

      {runPart.lines.length > 0 ? (
        <ConsolePanelSection title={messages.thisRun}>
          <RunLines line={line} part={runPart} rowProps={rowProps} />
        </ConsolePanelSection>
      ) : null}
    </ConsolePanel>
  )
}

function Message({
  line: { level, message },
  name,
  code,
  said,
}: {
  readonly line: SixbLogLine
  readonly name: string | undefined
  readonly code: string | undefined
  /** What the error said, where the message is its writer's own. */
  readonly said: string | undefined
}) {
  const about = [said, [name === "Error" ? undefined : name, code].filter(Boolean).join(" · ")]
  const text = "break-words whitespace-pre-wrap [overflow-wrap:anywhere]"
  const details = about.map((detail) =>
    detail ? (
      <p key={detail} className={cn("mt-1 font-normal text-muted-foreground", text)}>
        {detail}
      </p>
    ) : null
  )
  if (level !== "error" && level !== "warn") {
    return (
      <div className="text-sm leading-5 font-medium">
        <p className={text}>{message}</p>
        {details}
      </div>
    )
  }
  return (
    <div
      className={cn(
        "rounded-xl px-3.5 py-3 text-[0.8125rem] leading-5",
        level === "error" ? "bg-red-500/[0.08]" : "bg-amber-500/[0.12]"
      )}
    >
      <p
        className={cn(
          text,
          level === "error"
            ? "text-red-700 dark:text-red-400"
            : "text-amber-800 dark:text-amber-300"
        )}
      >
        {message}
      </p>
      {details}
    </div>
  )
}

/** A short value sits beside its name, and an object or a long text under it. */
function Field({ name, value }: { readonly name: string; readonly value: unknown }) {
  const isObject = typeof value === "object" && value !== null
  const text = valueText(value, isObject)
  const below = text.includes("\n") || text.length > 60
  return (
    <div className={cn("flex gap-x-4", below ? "flex-col" : "justify-between")}>
      <dt className="shrink-0 text-muted-foreground">{name}</dt>
      <dd
        className={cn(
          "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]",
          below ? "max-h-72 overflow-y-auto rounded-lg bg-muted/60 px-2.5 py-2" : "text-right"
        )}
      >
        {text}
      </dd>
    </div>
  )
}

/** Where the message was written before, when it was more than twice. */
function SameMessage({ line }: { readonly line: SixbLogLine }) {
  const messages = useLogMessages()
  const numbers = useNumbers()
  const locale = useLocale()
  const { level, message, context } = line
  const { kind, definitionId } = context.run
  const search = (message.split("\n", 1)[0] ?? "").slice(0, LONGEST_SEARCH).trim()
  const { data } = useQuery({
    queryKey: ["console", "logs", "same-message", kind, definitionId, level, message],
    queryFn: async () => {
      const to = Date.now()
      const { lines, hasMore } = await logsOf(kind)
        .levels(level)
        .search(search)
        .tail({ from: new Date(to - DAY_MS), limit: RUN_LINES })
      const same = lines.filter(
        (other) => other.message === message && other.context.run.definitionId === definitionId
      )
      return { to, times: same.map(({ at }) => at), hasMore }
    },
    enabled: search.length > 0,
    retry: false,
    staleTime: DAY_REFRESH_MS,
  })
  const [first] = data?.times ?? []
  if (!data || first === undefined || data.times.length < 3) return null

  const count = numbers.count(data.times.length)
  return (
    <ConsolePanelSection title={messages.thisMessage}>
      <div aria-hidden className="relative mb-1.5 h-[22px] overflow-hidden border-b border-border">
        {data.times.map((at, index) => (
          <i
            key={`${index}:${at}`}
            style={{
              left: `min(${dayPosition(new Date(at).getTime(), data.to) * 100}%, calc(100% - 2px))`,
            }}
            className={cn(
              "absolute inset-y-1 w-0.5 rounded-[1px]",
              level === "error" ? "bg-red-600 dark:bg-red-400" : "bg-foreground/35"
            )}
          />
        ))}
      </div>
      <p className="text-[0.8125rem] leading-5 text-muted-foreground">
        {data.hasMore
          ? messages.timesOrMore(count)
          : messages.times(count, clockTime(new Date(first), data.to, locale))}
      </p>
    </ConsolePanelSection>
  )
}

/** What the run wrote, around the open line, and how it ended where that is known. */
function RunLines({
  line,
  part: { lines, moreBefore, moreAfter },
  rowProps,
}: {
  readonly line: SixbLogLine
  readonly part: LogPart
  readonly rowProps: OpenPanel["rowProps"]
}) {
  const messages = useLogMessages()
  const statusLabels = useRunStatusLabels()
  const numbers = useNumbers()
  const { run } = line.context
  const last = lines.at(-1)
  const failed = !moreAfter && last !== undefined && isRunFailure(last)
  const { data: active } = useQuery({
    ...listActiveRunsOptions(),
    enabled: !failed,
    retry: false,
    refetchInterval: ACTIVE_EVERY_MS,
  })
  const status = active?.runs.find(({ kind, id }) => kind === run.kind && id === run.id)?.status

  const index = lines.findIndex(({ cursor }) => cursor === line.cursor)
  const from = Math.max(0, Math.min(index - RUN_LINES_SHOWN / 2, lines.length - RUN_LINES_SHOWN))
  const shown = lines.slice(from, from + RUN_LINES_SHOWN)
  const later = lines.length - from - shown.length
  const atEnd = later === 0 && !moreAfter

  return (
    <>
      {moreBefore ? (
        <Note>{messages.moreEarlier}</Note>
      ) : from > 0 ? (
        <Note>{messages.earlierLines(from, numbers.count(from))}</Note>
      ) : null}
      <ol className="-mx-2">
        {shown.map((other) => (
          <li key={other.cursor}>
            <Link
              {...panelLink(rowProps(lineId(other)))}
              aria-current={other.cursor === line.cursor || undefined}
              className="grid grid-cols-[5.25rem_minmax(0,1fr)] items-baseline gap-x-2.5 rounded-md px-2 py-1 text-[0.8125rem] leading-5 outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring aria-[current]:bg-muted max-md:py-2"
            >
              <LineTime at={other.at} className="text-xs" />
              <span
                className={cn(
                  "line-clamp-3 [overflow-wrap:anywhere]",
                  levelTextClass[other.level],
                  "font-normal"
                )}
              >
                {other.message}
              </span>
            </Link>
          </li>
        ))}
      </ol>
      {moreAfter ? (
        <Note>{messages.moreLater}</Note>
      ) : later > 0 ? (
        <Note>{messages.laterLines(later, numbers.count(later))}</Note>
      ) : null}
      {!atEnd || !(failed || status) ? null : (
        <p className="grid grid-cols-[5.25rem_minmax(0,1fr)] gap-x-2.5 py-1 text-[0.8125rem] leading-5 text-muted-foreground">
          <span className="col-start-2">
            {failed
              ? messages.failed
              : status === "running"
                ? messages.stillRunning
                : status && statusLabels[status]}
          </span>
        </p>
      )}
    </>
  )
}

function Note({ children }: { readonly children: ReactNode }) {
  return <p className="py-1 text-[0.8125rem] leading-5 text-muted-foreground">{children}</p>
}

/** A panel's own links are no rows of the page: the arrow keys go through those alone. */
function panelLink({ to, replace, state }: ReturnType<OpenPanel["rowProps"]>) {
  return { to, replace, state }
}

/** The run's page, or where its kind has none, the page of what ran. */
function useSourceLink({ kind, id, definitionId }: SixbLogLine["context"]["run"]) {
  const messages = useLogMessages()
  const { open } = useDefinitionMessages()
  if (kind === "workflow") return { label: messages.openRun, href: workflowRunHref(id) }
  if (kind === "action") return { label: messages.openRun, href: actionRunHref(id) }
  if (definitionId === undefined) return undefined
  if (kind === "pipeline") return { label: messages.openRun, href: pipelineHref(definitionId, id) }
  if (kind === "sync") return { label: open.sync, href: syncHref(definitionId) }
  if (kind === "projection") return { label: open.projection, href: projectionHref(definitionId) }
  const [connector] = definitionId.split("/")
  return kind === "webhook" && connector
    ? { label: messages.openConnector, href: connectorHref(connector) }
    : undefined
}
