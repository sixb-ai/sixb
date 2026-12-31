import { Button } from "@sixb/ui/components"
import { useLocale } from "@sixb/ui/lib/i18n"
import { ArrowUp } from "lucide-react"
import {
  memo,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useDefinitionMessages } from "../definitions/messages"
import type { OpenPanel } from "../definitions/open-panel"
import { LineRow } from "./line-row"
import { groupLines, type LineGroup, lineId, parseLineId } from "./lines"
import { LOADED_ALONE, type LogWindow, type LogWindowStore } from "./log-window"
import { useLogMessages } from "./messages"
import type { useRunNames } from "./names"

/** How far from an end of what is loaded the list asks for more. */
const MORE_WITHIN = 1200
/** How many rows it asks for at a time. */
const ROWS_WANTED = 100
/** Scrolled further than this, the reader is no longer at the latest lines. */
const AWAY_AFTER = 40

/** What the reader has on screen, by the times of its first and last lines. */
export interface LogView {
  readonly newest: string
  readonly oldest: string
}

/**
 * The lines, newest first, in a scroller of their own. New ones come in at the top while the reader
 * is there, and leave what they read where it is once they have scrolled down.
 */
export function LogList({
  window,
  store,
  query,
  openId,
  openAt,
  rowProps,
  nameRun,
  onView,
}: {
  readonly window: LogWindow
  readonly store: LogWindowStore
  readonly query: string
  readonly openId: string | undefined
  /** When the open line was written, once known: it may be nowhere near the lines loaded. */
  readonly openAt: string | undefined
  readonly rowProps: OpenPanel["rowProps"]
  readonly nameRun: ReturnType<typeof useRunNames>
  readonly onView: (view: LogView | undefined) => void
}) {
  const messages = useLogMessages()
  const scrollerRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLOListElement>(null)
  // The first row on screen and where it is, to put it back there when lines come in above it.
  const held = useRef<{ readonly key: string | undefined; readonly top: number }>(undefined)
  const target = useRef<LogWindow["target"]>(undefined)
  const shownId = useRef<string>(undefined)
  const soughtId = useRef<string>(undefined)
  const [away, setAway] = useState(false)
  const groups = useLineGroups(window.lines)
  const { hasNewer, hasOlder } = window
  const loaded = window.lines.length
  // A run that repeats a message is one row, so a page can take thousands of lines to fill.
  const loadsAlone = loaded < LOADED_ALONE

  const settle = useCallback(() => {
    const scroller = scrollerRef.current
    const list = listRef.current
    if (!scroller || !list) return
    const { scrollTop, clientHeight, scrollHeight } = scroller
    const rows = rowsOf(list)
    const first = rows[firstBelow(rows, scrollTop)]
    const last = rows[firstBelow(rows, scrollTop + clientHeight) - 1] ?? rows.at(-1)
    const atLatest = scrollTop < 4 && !hasNewer

    held.current =
      atLatest || !first ? undefined : { key: first.dataset.key, top: first.offsetTop - scrollTop }
    setAway(hasNewer || scrollTop > AWAY_AFTER)
    const fills = firstBelow(rows, scrollTop + clientHeight + MORE_WITHIN) + 1
    store.follow(atLatest, atLatest ? countLines(groups.slice(0, fills)) : 0)
    onView(
      first?.dataset.newest && last?.dataset.oldest
        ? { newest: first.dataset.newest, oldest: last.dataset.oldest }
        : undefined
    )
    if (loadsAlone && scrollHeight - scrollTop - clientHeight < MORE_WITHIN) {
      store.loadOlder((loaded / groups.length) * ROWS_WANTED)
    }
    if (scrollTop < MORE_WITHIN) store.loadNewer()
  }, [store, hasNewer, onView, groups, loaded, loadsAlone])

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const list = listRef.current
    if (!scroller || !list) return
    const rows = rowsOf(list)

    if (window.target !== target.current) {
      target.current = window.target
      const row = rowOf(rows, groups, window.target?.cursor)
      scroller.scrollTop = !window.hasNewer && row === rows[0] ? 0 : (row?.offsetTop ?? 0)
    } else if (held.current) {
      const { key, top } = held.current
      const row = rows.find((candidate) => candidate.dataset.key === key)
      if (row) scroller.scrollTop = row.offsetTop - top
    }
    settle()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- it runs when the rows change.
  }, [groups, window.target, settle])

  // An address, or a line of the panel, can open a line that is off screen or not loaded.
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const list = listRef.current
    if (!openId || !scroller || !list || shownId.current === openId || !window.loaded) return

    const row = rowOf(rowsOf(list), groups, parseLineId(openId)?.cursor)
    if (row) {
      shownId.current = openId
      const top = row.offsetTop - scroller.scrollTop
      if (top < 0 || top + row.offsetHeight > scroller.clientHeight) {
        scroller.scrollTop = row.offsetTop - scroller.clientHeight * 0.35
      }
      return
    }
    if (openAt === undefined || soughtId.current === openId) return
    soughtId.current = openId
    store.goTo(new Date(openAt))
  }, [openId, openAt, groups, window.loaded, store])

  const loadMore = () => store.loadOlder((loaded / groups.length) * ROWS_WANTED)

  const toLatest = () => {
    if (hasNewer) {
      store.goTo()
      return
    }
    // At once: a line that came in on the way would hold the list where it was.
    if (scrollerRef.current) scrollerRef.current.scrollTop = 0
    settle()
  }

  return (
    <div className="relative min-h-0 flex-1">
      <div
        ref={scrollerRef}
        onScroll={settle}
        className="h-full overflow-y-auto overscroll-contain [overflow-anchor:none]"
      >
        <div className="@container/logs mx-auto w-full max-w-6xl px-3 md:px-8">
          <Rows
            listRef={listRef}
            groups={groups}
            query={query}
            openId={openId}
            rowProps={rowProps}
            nameRun={nameRun}
          />
          {hasOlder && !loadsAlone ? (
            <div className="flex justify-center pt-4">
              <Button type="button" variant="outline" size="sm" onClick={loadMore}>
                {messages.loadOlder}
              </Button>
            </div>
          ) : null}
          <div className="h-[calc(4rem+var(--safe-bottom,0px))]" />
        </div>
      </div>
      {away ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-[calc(1.25rem+var(--safe-bottom,0px))] flex justify-center">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={toLatest}
            className="pointer-events-auto rounded-full bg-card px-3.5 shadow-lg max-md:h-10"
          >
            <ArrowUp />
            {messages.latest}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/** The rows of the lines, where a row no new line changed stays the same object. */
function useLineGroups(lines: LogWindow["lines"]): readonly LineGroup[] {
  const previous = useRef<readonly LineGroup[]>([])
  const groups = useMemo(() => groupLines(lines, "newest first", previous.current), [lines])
  previous.current = groups
  return groups
}

/** Drawn again when its lines change, not with all else the page does. */
const Rows = memo(function Rows({
  listRef,
  groups,
  query,
  openId,
  rowProps,
  nameRun,
}: {
  readonly listRef: RefObject<HTMLOListElement | null>
  readonly groups: readonly LineGroup[]
  readonly query: string
  readonly openId: string | undefined
  readonly rowProps: OpenPanel["rowProps"]
  readonly nameRun: ReturnType<typeof useRunNames>
}) {
  const openCursor = parseLineId(openId)?.cursor
  let day = dayOf(new Date())

  return (
    <ol ref={listRef} className="relative pt-2">
      {groups.flatMap((group) => {
        const [line] = group.lines
        const itsDay = dayOf(new Date(line.at))
        const heading = itsDay === day ? [] : [<DayHeading key={itsDay} at={line.at} />]
        day = itsDay
        const isOpen = group.lines.some(({ cursor }) => cursor === openCursor)
        return [
          ...heading,
          <Item
            key={group.key}
            group={group}
            query={query}
            isOpen={isOpen}
            rowProps={rowProps}
            nameRun={nameRun}
          />,
        ]
      })}
    </ol>
  )
})

/**
 * Off screen a row is not drawn, only as tall as it would be. A new line comes in many times a
 * second, over thousands of rows it leaves as they are.
 */
const Item = memo(function Item({
  group,
  query,
  isOpen,
  rowProps,
  nameRun,
}: {
  readonly group: LineGroup
  readonly query: string
  readonly isOpen: boolean
  readonly rowProps: OpenPanel["rowProps"]
  readonly nameRun: ReturnType<typeof useRunNames>
}) {
  const { kinds } = useDefinitionMessages()
  const [line] = group.lines
  const { run } = line.context
  return (
    <li
      data-key={group.key}
      data-newest={group.lines[0].at}
      data-oldest={group.lines.at(-1)?.at}
      className="px-0.5 py-px [contain-intrinsic-size:auto_56px] [content-visibility:auto] max-md:border-b max-md:border-border/60 @[40rem]/logs:[contain-intrinsic-size:auto_28px]"
    >
      <LineRow
        group={group}
        run={{ kind: kinds[run.kind], name: nameRun(run) }}
        query={query}
        link={{ ...rowProps(lineId(line)), "aria-current": isOpen || undefined }}
      />
    </li>
  )
})

function DayHeading({ at }: { readonly at: string }) {
  const messages = useLogMessages()
  const locale = useLocale()
  const date = new Date(at)
  const yesterday = new Date()
  yesterday.setDate(yesterday.getDate() - 1)
  return (
    <li className="px-2.5 pt-4 pb-1 text-xs font-medium text-muted-foreground">
      {dayOf(date) === dayOf(yesterday)
        ? messages.yesterday
        : date.toLocaleDateString(locale, { weekday: "long", month: "long", day: "numeric" })}
    </li>
  )
}

function countLines(groups: readonly LineGroup[]): number {
  return groups.reduce((count, { lines }) => count + lines.length, 0)
}

function dayOf(date: Date): string {
  return date.toDateString()
}

/** The list's rows of lines, without the days that head them. */
function rowsOf(list: HTMLElement): readonly HTMLElement[] {
  return Array.from(list.querySelectorAll<HTMLElement>("[data-key]"))
}

/** The row a line is in. */
function rowOf(
  rows: readonly HTMLElement[],
  groups: readonly LineGroup[],
  cursor: string | undefined
): HTMLElement | undefined {
  if (cursor === undefined) return undefined
  const group = groups.find(({ lines }) => lines.some((line) => line.cursor === cursor))
  return group && rows.find(({ dataset }) => dataset.key === group.key)
}

/** The place of the first row that ends below a height. */
function firstBelow(rows: readonly HTMLElement[], height: number): number {
  let low = 0
  let high = rows.length
  while (low < high) {
    const middle = (low + high) >> 1
    const row = rows[middle]
    if (row && row.offsetTop + row.offsetHeight <= height) low = middle + 1
    else high = middle
  }
  return low
}
