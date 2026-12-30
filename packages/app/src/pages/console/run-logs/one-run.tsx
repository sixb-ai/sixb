import { isSixbApiError } from "@sixb/client"
import { listLogsOptions, useSixbLogs } from "@sixb/client/hooks"
import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { ScrollText } from "lucide-react"
import { useMemo } from "react"
import { Link } from "react-router-dom"
import { ConsolePanelSection } from "../../../shell/console-panel"
import { logLineHref } from "../../routes"
import { PageSection, Panel, PanelEmpty, useSectionUiMessages } from "../../section-ui"
import { useOpenPanel, useRowKeys } from "../definitions/open-panel"
import { runLogs } from "./builders"
import { LinePanel, MissingLinePanel, useOpenLine } from "./line-panel"
import { LineRow } from "./line-row"
import { groupLines, lineId, type LogKind } from "./lines"
import { useLogMessages } from "./messages"
import { useRunNames } from "./names"

/** What one run wrote, oldest first, under the run's other details. A line opens its panel. */
export function RunLogs({
  kind,
  runId,
}: {
  readonly kind: "workflow" | "action"
  readonly runId: string
}) {
  const messages = useLogMessages()
  const { deniedTitle, unavailableTitle } = useSectionUiMessages()
  const builder = useMemo(() => runLogs(kind, runId), [kind, runId])
  const access = useLogsAccess()
  const denied = access === "denied"
  const { lines, error } = useSixbLogs(builder, { enabled: access === "allowed" })
  const groups = useMemo(() => groupLines(lines, "oldest first"), [lines])
  const { openId, close, rowProps } = useOpenPanel()
  const nameRun = useRunNames()
  const open = useOpenLine(openId, lines)
  useRowKeys(open.line !== undefined)

  return (
    <PageSection title={messages.title}>
      <Panel>
        {lines.length === 0 && (denied || error) ? (
          <PanelEmpty
            icon={ScrollText}
            tone="error"
            title={denied ? deniedTitle : unavailableTitle}
            description={denied ? messages.denied : (error ?? undefined)}
          />
        ) : lines.length === 0 ? (
          // Nothing went wrong: one line says so, without taking the room of a failure.
          <p className="flex items-center gap-2 px-4 py-3 text-sm text-muted-foreground">
            <ScrollText aria-hidden className="size-4 shrink-0" />
            {messages.runEmpty}
          </p>
        ) : (
          <ol className="@container/logs max-h-[28rem] overflow-y-auto p-1.5">
            {groups.map((group) => (
              <li key={group.key} className="p-px">
                <LineRow
                  group={group}
                  link={{
                    ...rowProps(lineId(group.lines[0])),
                    "aria-current": group.lines.some((line) => line === open.line) || undefined,
                  }}
                />
              </li>
            ))}
          </ol>
        )}
      </Panel>
      {open.line ? (
        <LinePanel
          line={open.line}
          runPart={open.runPart}
          name={nameRun(open.line.context.run)}
          rowProps={rowProps}
          onClose={close}
          onRunPage
        />
      ) : open.missing ? (
        <MissingLinePanel onClose={close} />
      ) : null}
    </PageSection>
  )
}

const LATEST_LINES = 20

/** The last lines of one run, in a panel about more than its logs. A run without any has no part. */
export function LatestLogs({ kind, runId }: { readonly kind: LogKind; readonly runId: string }) {
  const messages = useLogMessages()
  const locale = useLocale()
  const builder = useMemo(() => runLogs(kind, runId), [kind, runId])
  const access = useLogsAccess()
  const { lines } = useSixbLogs(builder, {
    enabled: access === "allowed",
    history: LATEST_LINES,
    max: LATEST_LINES,
  })
  if (lines.length === 0) return null

  return (
    <ConsolePanelSection title={messages.title}>
      <ol className="flex flex-col rounded-xl bg-muted/60 px-1.5 py-2 font-mono text-[0.6875rem] leading-[1.125rem]">
        {lines.map((line) => (
          <li key={line.cursor}>
            <Link
              to={logLineHref(lineId(line))}
              className="flex gap-2.5 rounded-md px-2 py-px outline-none hover:bg-foreground/[0.05] focus-visible:ring-2 focus-visible:ring-ring max-md:py-1"
            >
              <time dateTime={line.at} className="shrink-0 text-muted-foreground tabular-nums">
                {new Date(line.at).toLocaleTimeString(locale, {
                  hour: "numeric",
                  minute: "2-digit",
                  second: "2-digit",
                })}
              </time>
              <span
                className={cn(
                  "line-clamp-4 min-w-0 break-words",
                  line.level === "error" && "text-red-700 dark:text-red-400",
                  line.level === "warn" && "text-amber-700 dark:text-amber-400"
                )}
              >
                {line.message}
              </span>
            </Link>
          </li>
        ))}
      </ol>
    </ConsolePanelSection>
  )
}

/**
 * Whether this person may read logs. The live stream reports a refusal only by closing, and then
 * reconnects, so one line of history is read first and the stream opens only once that is allowed.
 */
function useLogsAccess(): "checking" | "denied" | "allowed" {
  const probe = useQuery({
    ...listLogsOptions({ query: { limit: 1 } }),
    retry: false,
    staleTime: 60_000,
  })
  if (probe.isPending) return "checking"
  return isSixbApiError(probe.error) && probe.error.status === 403 ? "denied" : "allowed"
}
