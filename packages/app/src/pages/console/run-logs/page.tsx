import { isSixbApiError } from "@sixb/client"
import { getLogDayOptions } from "@sixb/client/hooks"
import type { LogLevel } from "@sixb/client/logs"
import {
  Button,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@sixb/ui/components"
import { useIsMobile } from "@sixb/ui/hooks"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { ScrollText } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { useSearchParams } from "react-router-dom"
import { usePageTitle } from "../../../shell/page-title"
import { PhoneBarActions } from "../../../shell/phone/top-bar"
import { SectionWorkspace } from "../../section-page"
import {
  PageTabs,
  PanelEmpty,
  SkeletonText,
  useLoadFailure,
  useSectionUiMessages,
} from "../../section-ui"
import { useDefinitionMessages } from "../definitions/messages"
import { useOpenPanel, useRowKeys } from "../definitions/open-panel"
import { DAY_REFRESH_MS } from "../definitions/run-day"
import { isLogKind, logKinds, logsOf, LONGEST_SEARCH } from "./builders"
import { LinePanel, MissingLinePanel, useOpenLine } from "./line-panel"
import { lineId } from "./lines"
import { LogDay, markView } from "./log-day"
import { LogList, type LogView } from "./log-list"
import { createLogWindow, type LogWindow } from "./log-window"
import { useLogMessages } from "./messages"
import { useRunNames } from "./names"

const tabs = ["all", "warn", "error"] as const
type Tab = (typeof tabs)[number]

/** How long after the last key a search is made. */
const SEARCH_AFTER_MS = 250
/** New lines count the day again, no more often than this. */
const COUNT_AGAIN_MS = 10_000

/** Console › Logs: what runs write as they work, live, and how the last 24 hours of it went. */
export function ConsoleLogsPage() {
  const messages = useLogMessages()
  usePageTitle(messages.title)
  return (
    <SectionWorkspace section="console" page="logs">
      <Logs />
    </SectionWorkspace>
  )
}

function Logs() {
  const messages = useLogMessages()
  const definitionMessages = useDefinitionMessages()
  const { retry } = useSectionUiMessages()
  const [params, setParam] = useFilterParams()
  const kindParam = params.get("kind")
  const kind = isLogKind(kindParam) ? kindParam : undefined
  const tab = tabs.find((candidate) => candidate === params.get("level")) ?? "all"
  const level = tab === "all" ? undefined : tab
  const search = (params.get("search") ?? "").trim().slice(0, LONGEST_SEARCH)

  const { window, store } = useLogWindow(kind, level, search)
  const day = useQuery({
    ...getLogDayOptions({ query: { kind, search: search || undefined } }),
    retry: false,
    refetchInterval: DAY_REFRESH_MS,
    // A new search keeps the bars of the last one until its own arrive.
    placeholderData: (previous) => previous,
  })
  useCountAgain(day, window)

  const { openId, close, rowProps } = useOpenPanel()
  const open = useOpenLine(openId, window.lines)
  useRowKeys(open.line !== undefined)
  const nameRun = useRunNames()

  const viewRef = useRef<HTMLElement>(null)
  const view = useRef<LogView>(undefined)
  const dayData = day.data
  const onView = useCallback(
    (next: LogView | undefined) => {
      view.current = next
      markView(viewRef.current, dayData, next)
    },
    [dayData]
  )
  useEffect(() => markView(viewRef.current, dayData, view.current), [dayData])

  const counts = dayData && countLevels(dayData.counts)
  const failure = useLoadFailure(window.error, { denied: messages.denied })
  const refused = isSixbApiError(window.error) && window.error.status === 403
  const filtered = kind !== undefined || level !== undefined || search !== ""

  return (
    <>
      <header className="mx-auto flex w-full max-w-6xl shrink-0 flex-col gap-3 px-5 pt-3 md:px-10 md:pt-14">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <h1 className="text-[1.625rem] leading-8 font-semibold tracking-[-0.025em] max-md:sr-only">
            {messages.title}
          </h1>
          <Connection window={window} />
          {window.error && window.lines.length > 0 ? (
            <Button type="button" variant="outline" size="sm" onClick={store.retry}>
              {retry}
            </Button>
          ) : null}
          <div className="ml-auto flex flex-wrap items-center gap-2 max-md:w-full">
            <Find
              value={params.get("search") ?? ""}
              onChange={(next) => setParam("search", next)}
            />
            <Select
              value={kind ?? "all"}
              onValueChange={(next) => setParam("kind", next === "all" ? "" : next)}
            >
              <SelectTrigger
                aria-label={messages.kind}
                className="bg-card text-[0.8125rem] shadow-none data-[size=default]:h-[34px] max-md:data-[size=default]:h-10"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" align="end">
                <SelectItem value="all">{messages.everyKind}</SelectItem>
                {logKinds.map((option) => (
                  <SelectItem key={option} value={option}>
                    {definitionMessages.lists[option]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <PageTabs<Tab>
              variant="segmented"
              className="mt-0 self-center max-md:w-full max-md:*:flex-1 max-md:*:justify-center"
              label={messages.level}
              tabs={[
                { id: "all", label: messages.tabs.all, count: counts?.all },
                { id: "warn", label: messages.tabs.warn, count: counts?.warn },
                { id: "error", label: messages.tabs.error, count: counts?.error, bad: true },
              ]}
              value={tab}
              onChange={(next) => setParam("level", next === "all" ? "" : next)}
            />
          </div>
        </div>
        {dayData ? (
          <LogDay day={dayData} level={level} onGo={store.goTo} viewRef={viewRef} />
        ) : day.isError ? null : (
          <div className="h-[4.25rem]" />
        )}
      </header>

      {!window.loaded ? (
        <ListSkeleton />
      ) : window.lines.length > 0 ? (
        <LogList
          window={window}
          store={store}
          query={search.toLowerCase()}
          openId={openId}
          openAt={open.line?.at}
          rowProps={rowProps}
          nameRun={nameRun}
          onView={onView}
        />
      ) : window.error ? (
        <PanelEmpty
          icon={ScrollText}
          tone="error"
          {...failure}
          {...(refused
            ? {}
            : {
                action: (
                  <Button type="button" variant="outline" size="sm" onClick={store.retry}>
                    {retry}
                  </Button>
                ),
              })}
        />
      ) : filtered ? (
        <p className="py-16 text-center text-sm text-muted-foreground">
          {definitionMessages.nothingFound}
        </p>
      ) : (
        <PanelEmpty icon={ScrollText} title={messages.emptyTitle} description={messages.empty} />
      )}

      {open.line ? (
        <LinePanel
          key={lineId(open.line)}
          line={open.line}
          runPart={open.runPart}
          name={nameRun(open.line.context.run)}
          rowProps={rowProps}
          onClose={close}
        />
      ) : open.missing ? (
        <MissingLinePanel onClose={close} />
      ) : null}
    </>
  )
}

/** The filters, in the address. An empty value takes its own out. */
function useFilterParams() {
  const [params, setParams] = useSearchParams()
  const setParam = (name: "kind" | "level" | "search", value: string) =>
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        if (value.trim()) next.set(name, value)
        else next.delete(name)
        return next
      },
      { replace: true }
    )
  return [params, setParam] as const
}

function useLogWindow(
  kind: Parameters<typeof logsOf>[0],
  level: LogLevel | undefined,
  search: string
) {
  const store = useMemo(() => {
    const byKind = logsOf(kind)
    const byLevel = level ? byKind.levels(level) : byKind
    return createLogWindow(search ? byLevel.search(search) : byLevel)
  }, [kind, level, search])
  useEffect(() => store.open(), [store])
  const window = useSyncExternalStore(store.subscribe, store.get, store.get)

  // The lines of the last filter stay until those of the new one are here.
  const loaded = useRef(window)
  if (window.loaded) loaded.current = window
  return { window: loaded.current, store }
}

/** Counts the day again as lines come in, so its bars and tabs do not lag far behind the list. */
function useCountAgain(
  { dataUpdatedAt, refetch }: { readonly dataUpdatedAt: number; readonly refetch: () => unknown },
  { lines, connection }: LogWindow
) {
  const newest = connection === "live" ? lines[0]?.cursor : undefined
  useEffect(() => {
    if (newest && dataUpdatedAt > 0 && Date.now() - dataUpdatedAt > COUNT_AGAIN_MS) refetch()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a new line is what counts again.
  }, [newest])
}

function countLevels(
  counts: readonly { readonly level: LogLevel; readonly lines: number }[]
): Record<Tab, number> {
  const total = { all: 0, warn: 0, error: 0 }
  for (const { level, lines } of counts) {
    total.all += lines
    if (level === "warn" || level === "error") total[level] += lines
  }
  return total
}

/** Searches a moment after the last key, since each search is one of the server's. */
function Find({
  value,
  onChange,
}: {
  readonly value: string
  readonly onChange: (value: string) => void
}) {
  const messages = useLogMessages()
  const { find } = useDefinitionMessages()
  const [typed, setTyped] = useState<string>()
  const change = useRef(onChange)
  change.current = onChange

  useEffect(() => {
    if (typed === undefined) return
    const timer = setTimeout(() => {
      change.current(typed)
      setTyped(undefined)
    }, SEARCH_AFTER_MS)
    return () => clearTimeout(timer)
  }, [typed])

  return (
    <Input
      type="search"
      value={typed ?? value}
      onChange={(event) => setTyped(event.target.value)}
      placeholder={find}
      aria-label={messages.findInLogs}
      autoComplete="off"
      maxLength={LONGEST_SEARCH}
      className="h-[34px] bg-card shadow-none max-md:h-10 max-md:min-w-32 max-md:flex-1 md:w-44"
    />
  )
}

/** Beside the title, or in a phone's top bar. Nothing at an earlier time, where nothing comes in. */
function Connection({ window: { connection } }: { readonly window: LogWindow }) {
  const messages = useLogMessages()
  const isMobile = useIsMobile()
  if (!connection) return null

  const status = (
    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <i
        aria-hidden
        className={cn(
          "size-[7px] rounded-full",
          connection === "live" && "bg-blue-500 motion-safe:animate-pulse dark:bg-blue-400",
          connection === "connecting" && "bg-foreground/30",
          connection === "disconnected" && "bg-red-600 dark:bg-red-400"
        )}
      />
      {messages[connection]}
    </span>
  )
  return isMobile ? <PhoneBarActions>{status}</PhoneBarActions> : status
}

function ListSkeleton() {
  return (
    <div aria-hidden className="mx-auto w-full max-w-6xl px-5 pt-3 md:px-10">
      {["w-64", "w-80", "w-56", "w-72", "w-64", "w-96", "w-60", "w-72"].map((width, index) => (
        <div key={`${width}${index}`} className="flex h-[30px] items-center gap-6">
          <SkeletonText className="ml-5 h-2.5 w-14" />
          <SkeletonText className="h-2.5 w-28" />
          <SkeletonText className={cn("h-2.5", width)} />
        </div>
      ))}
    </div>
  )
}
