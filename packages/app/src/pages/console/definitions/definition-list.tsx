/**
 * One list for every kind of definition: the project's folders on the left, and beside each name
 * the runs of the last 24 hours on one shared day, so a cause lines up with its effect.
 *
 * On a narrow page a name sits over its day, and a folder shows what is failing or running, then how
 * many more it holds.
 *
 * A row opens its panel beside the list, and the arrow keys then go from row to row.
 */
import { Button, Input } from "@sixb/ui/components"
import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { ChevronDown, Folder, type LucideIcon } from "lucide-react"
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom"
import { isKeyTaken } from "../../../shell/console-panel"
import { SectionPage } from "../../section-page"
import {
  PageTabs,
  Panel,
  PanelEmpty,
  SkeletonText,
  useLoadFailure,
  useRunStatusLabels,
  Warning,
} from "../../section-ui"
import { LateEvents } from "../late-events"
import { age, Elapsed, formatSpan, useNow } from "./clock"
import { DayAxis, DayLines, DayTimeline } from "./day-timeline"
import { OpenDefinitionContext } from "./definition-panel"
import { useDefinitionMessages } from "./messages"
import {
  DAY_MS,
  type DefinitionDay,
  type DefinitionState,
  definitionState,
  mergeMarks,
  type RunDay,
} from "./run-day"
import { definitionTree, folderPath, shortName, type TreeFolder, type TreeRow } from "./tree"

export interface DefinitionItem {
  readonly id: string
  readonly folder?: string
  /** What else a search finds it by, such as what it reads and fills. */
  readonly keywords?: readonly string[]
  /** A mark for where it comes from, such as a connector's, and what to compare it by. */
  readonly icon?: { readonly key: string; readonly mark: ReactNode }
  /** Its latest run failed, however long ago. */
  readonly failing: boolean
  /** What fails, when it is not simply its latest run, such as "2 failing" of a sync's accounts. */
  readonly problem?: string
  readonly lastRanAt?: string
  /** The latest run's figures, under the list's two columns. */
  readonly figures: readonly [ReactNode, ReactNode]
  /** The figure a narrow page has room for, when the second needs its column's name. */
  readonly brief?: ReactNode
  /** What stands in for the figures of one that has never run. */
  readonly never: string
}

export interface DefinitionListProps {
  /** The page's id in the Console. */
  readonly page: string
  /** What an id of this kind may start with, such as `sync`. */
  readonly kind: string
  readonly title: string
  readonly columns: readonly [string, string]
  /** Undefined while they load. */
  readonly items: readonly DefinitionItem[] | undefined
  readonly error: unknown
  readonly day: RunDay
  readonly empty: {
    readonly icon: LucideIcon
    readonly title: string
    readonly description: string
  }
  /**
   * The page's own views, in place of All, Running and Failing. Such a list is of what runs write,
   * not of what runs: a row keeps its figures whatever its day was.
   */
  readonly views?: ReactNode
  /** Where every run of this kind is listed. */
  readonly runsHref?: string
  /** A definition's `DefinitionPanel`, for the row that is open. */
  readonly panel: (id: string) => ReactNode
  /** What the page shows under the list, whether or not the list has anything. */
  readonly children?: ReactNode
}

type Show = "all" | "running" | "failing"

interface Entry extends DefinitionItem {
  readonly day: DefinitionDay | undefined
  readonly state: DefinitionState
}

const NOW_EVERY_MS = 30_000

/** The row whose panel is open, in the address. */
const OPEN_PARAM = "open"

/** Marks an address its list went to, so closing the panel is a step back. */
interface ListState {
  readonly fromList?: boolean
}

export function DefinitionList({
  page,
  kind,
  title,
  columns,
  items,
  error,
  day,
  empty,
  views,
  runsHref,
  panel,
  children,
}: DefinitionListProps) {
  const messages = useDefinitionMessages()
  const failure = useLoadFailure(error)
  const [params, setParams] = useSearchParams()
  const [search, setSearch] = useState("")
  const now = useNow(NOW_EVERY_MS) + day.behindMs
  const requested = params.get("show")
  const show: Show =
    !views && (requested === "running" || requested === "failing") ? requested : "all"
  const query = search.trim().toLowerCase()

  const entries = useMemo(
    () =>
      items?.map((item): Entry => {
        const itsDay = day.byId.get(item.id)
        return { ...item, day: itsDay, state: definitionState(itsDay, item, now) }
      }) ?? [],
    [items, day, now]
  )
  const opened = entries.find((entry) => entry.id === params.get(OPEN_PARAM))
  const close = useClosePanel()
  useRowKeys(opened !== undefined)

  const running = entries.filter((entry) => entry.state.active)
  const failing = entries.filter((entry) => entry.state.failing)
  const shown = { all: entries, running, failing }[show].filter((entry) =>
    [`${entry.folder ?? ""}/${entry.id}`, ...(entry.keywords ?? [])]
      .join(" ")
      .toLowerCase()
      .includes(query)
  )

  return (
    <SectionPage
      section="console"
      page={page}
      title={title}
      width="wide"
      actions={
        <>
          <Input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={messages.find}
            aria-label={messages.findIn(title)}
            autoComplete="off"
            className="h-[34px] bg-card shadow-none max-sm:h-10 max-sm:min-w-32 max-sm:flex-1 sm:w-44"
          />
          {views ?? (
            <PageTabs
              variant="segmented"
              className="mt-0 self-center max-sm:order-last max-sm:w-full max-sm:*:flex-1 max-sm:*:justify-center"
              label={messages.show}
              tabs={[
                { id: "all", label: messages.all, count: entries.length },
                { id: "running", label: messages.running, count: running.length },
                { id: "failing", label: messages.failing, count: failing.length, bad: true },
              ]}
              value={show}
              onChange={(next) =>
                setParams(
                  (current) => {
                    const changed = new URLSearchParams(current)
                    if (next === "all") changed.delete("show")
                    else changed.set("show", next)
                    return changed
                  },
                  { replace: true }
                )
              }
            />
          )}
          {runsHref ? (
            <Button asChild variant="outline" className="h-[34px] shadow-none max-sm:h-10">
              <Link to={runsHref}>{messages.allRuns}</Link>
            </Button>
          ) : null}
        </>
      }
    >
      <div className="-mt-3 flex flex-col gap-4">
        <LateEvents />
        {day.failed ? <Warning>{messages.dayUnavailable}</Warning> : null}
        {items === undefined && !error ? (
          <ListSkeleton />
        ) : items === undefined || items.length === 0 ? (
          <Panel>
            <PanelEmpty
              icon={empty.icon}
              {...(items === undefined
                ? { tone: "error", ...failure }
                : { title: empty.title, description: empty.description })}
            />
          </Panel>
        ) : shown.length === 0 ? (
          <p className="py-16 text-center text-sm text-muted-foreground">
            {query || show === "all"
              ? messages.nothingFound
              : show === "running"
                ? messages.nothingRunning
                : messages.nothingFailing}
          </p>
        ) : (
          <Tree
            page={page}
            kind={kind}
            columns={columns}
            entries={shown}
            opened={opened}
            now={now}
            behindMs={day.behindMs}
            settled={views !== undefined}
            narrowed={query.length > 0 || show !== "all"}
          />
        )}
        {children}
      </div>
      {opened ? (
        <OpenDefinitionContext.Provider
          value={{ ...opened, name: shortName(opened, kind), now, behindMs: day.behindMs, close }}
        >
          {panel(opened.id)}
        </OpenDefinitionContext.Provider>
      ) : null}
    </SectionPage>
  )
}

/** Back to the list alone: a step back when a row of it opened the panel. */
function useClosePanel(): () => void {
  const navigate = useNavigate()
  const location = useLocation()
  return useCallback(() => {
    if ((location.state as ListState | null)?.fromList) {
      navigate(-1)
      return
    }
    const params = new URLSearchParams(location.search)
    params.delete(OPEN_PARAM)
    navigate({ search: params.toString() }, { replace: true })
  }, [navigate, location])
}

const ROW_SELECTOR = "a[data-definition]"

/** With a panel open, up and down open the row before and after it. */
function useRowKeys(open: boolean) {
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0
      const target = event.target instanceof Element ? event.target : null
      if (step === 0 || isKeyTaken(event) || target?.closest("aside, [role=tab]")) return

      const rows = Array.from(document.querySelectorAll<HTMLElement>(ROW_SELECTOR))
      const at = rows.findIndex((row) => row.hasAttribute("aria-current"))
      const next = at === -1 ? undefined : rows[at + step]
      event.preventDefault()
      next?.focus()
      next?.click()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [open])
}

/** How much a list has room for: a name over its day, one figure beside it, or both. */
type Layout = "narrow" | "medium" | "wide"

interface TreeContext {
  readonly now: number
  readonly behindMs: number
  readonly narrow: boolean
  readonly layout: Layout
  readonly openId: string | undefined
  /** Rows keep their figures whatever their day was. */
  readonly settled: boolean
  /** Whether a folder shows what it holds; undefined until the reader says. */
  readonly folded: (path: string) => boolean | undefined
  readonly fold: (path: string, folded: boolean) => void
}

const TreeContext = createContext<TreeContext | null>(null)

function useTree(): TreeContext {
  const tree = useContext(TreeContext)
  if (!tree) throw new Error("[SixbApp] A definition's row belongs in a DefinitionList.")
  return tree
}

/** The folders someone opened or closed, by page and path, until they reload the app. */
const foldedFolders = new Map<string, boolean>()

/** Under these widths a name goes over its day, and a row has one figure. */
const NARROW_WIDTH = 480
const MEDIUM_WIDTH = 640

function Tree({
  page,
  kind,
  columns,
  entries,
  opened,
  now,
  behindMs,
  settled,
  narrowed,
}: {
  readonly page: string
  readonly kind: string
  readonly columns: readonly [string, string]
  readonly entries: readonly Entry[]
  readonly opened: Entry | undefined
  readonly now: number
  readonly behindMs: number
  readonly settled: boolean
  /** A search or a filter picked these: every folder shows all of them. */
  readonly narrowed: boolean
}) {
  const requested = useSearchParams()[0].get("folder")
  const ref = useRef<HTMLDivElement>(null)
  const layout = useLayout(ref)
  const narrow = layout === "narrow"
  const [, setFolds] = useState(0)
  const tree = useMemo(() => definitionTree(entries, kind), [entries, kind])

  // An address that names a folder opens the list at it, as the way back from a definition does.
  useLayoutEffect(() => {
    if (!requested) return
    const folders = requested.split("/")
    folders.forEach((_, depth) => {
      foldedFolders.set(`${page}:${folders.slice(0, depth + 1).join("/")}`, false)
    })
    setFolds((count) => count + 1)
    // The deepest one with a row: a folder of one has none, nor has an inner one on a narrow page.
    const rows = ref.current?.querySelectorAll<HTMLElement>("[data-folder]") ?? []
    Array.from(rows)
      .filter(({ dataset }) => isWithin(requested, dataset.folder ?? ""))
      .at(-1)
      ?.scrollIntoView({ block: "center" })
  }, [requested, page])

  // An address can open a row of a folder that is closed, or one further down.
  const openId = opened?.id
  const openFolder = opened?.folder
  useLayoutEffect(() => {
    if (openId === undefined) return
    const show = () => {
      const row = ref.current?.querySelector(`${ROW_SELECTOR}[aria-current]`)
      row?.scrollIntoView({ block: "nearest" })
      return row != null
    }
    if (show() || !openFolder) return
    const folders = openFolder.split("/")
    folders.forEach((_, depth) => {
      foldedFolders.set(`${page}:${folders.slice(0, depth + 1).join("/")}`, false)
    })
    setFolds((count) => count + 1)
    const frame = requestAnimationFrame(show)
    return () => cancelAnimationFrame(frame)
  }, [openId, openFolder, page])

  const context: TreeContext = {
    now,
    behindMs,
    narrow,
    layout,
    openId,
    settled,
    folded: (path) => (narrowed ? false : foldedFolders.get(`${page}:${path}`)),
    fold: (path, folded) => {
      foldedFolders.set(`${page}:${path}`, folded)
      setFolds((count) => count + 1)
    },
  }

  return (
    // Out by a row's padding, so names start under the title.
    <div ref={ref} className="-mx-2">
      <DayFrame now={now} columns={columns} layout={layout}>
        <TreeContext.Provider value={context}>
          <ul className="flex flex-col gap-3">
            {tree.folders.map((folder) => (
              <FolderItem key={folder.path} folder={folder} depth={0} />
            ))}
            {tree.rows.length > 0 ? (
              <li>
                <ul>
                  {tree.rows.map((row) => (
                    <DefinitionRow key={row.item.id} row={row} depth={0} within={row.within} />
                  ))}
                </ul>
              </li>
            ) : null}
          </ul>
        </TreeContext.Provider>
      </DayFrame>
    </div>
  )
}

const rowClass = "grid items-center rounded-lg px-2 text-[0.8125rem]"
const layoutClass: Record<Layout, string> = {
  /** Name, day and two figures, on one line. */
  wide: "grid-cols-[minmax(180px,290px)_minmax(0,1fr)_62px_74px] gap-x-5",
  medium: "grid-cols-[minmax(150px,200px)_minmax(0,1fr)_84px] gap-x-4",
  /** Name and one figure, over the day. */
  narrow: "grid-cols-[minmax(0,1fr)_auto] gap-x-3",
}
const narrowDayClass = "col-span-2 rounded-[3px] bg-muted"
const figureClass = "text-right whitespace-nowrap tabular-nums text-muted-foreground"

/**
 * The day every row shares: its hours above them, its lines behind them and the time under the
 * pointer. It holds the pointer's place, so moving it draws no row again.
 */
function DayFrame({
  now,
  columns,
  layout,
  children,
}: {
  readonly now: number
  readonly columns: readonly [string, string]
  readonly layout: Layout
  readonly children: ReactNode
}) {
  const dayRef = useRef<HTMLSpanElement>(null)
  const [at, setAt] = useState<number>()
  const narrow = layout === "narrow"
  const gridClass = cn("grid px-2", narrow ? "grid-cols-1" : layoutClass[layout])

  return (
    <div
      className="relative"
      onPointerMove={(event) => {
        const day = dayRef.current?.getBoundingClientRect()
        if (narrow || event.pointerType !== "mouse" || !day) return
        const fraction = (event.clientX - day.left) / day.width
        setAt(fraction >= 0 && fraction <= 1 ? fraction : undefined)
      }}
      onPointerLeave={() => setAt(undefined)}
    >
      <div
        className={cn(
          gridClass,
          "sticky top-0 z-10 h-8 items-center bg-background text-xs text-muted-foreground"
        )}
      >
        {narrow ? null : <span />}
        <DayAxis now={now} dayRef={dayRef} at={at} />
        {narrow
          ? null
          : columns.slice(layout === "medium" ? 1 : 0).map((column) => (
              <span key={column} className="text-right">
                {column}
              </span>
            ))}
      </div>
      {narrow ? null : (
        <div
          aria-hidden
          className={cn(gridClass, "pointer-events-none absolute inset-x-0 top-8 bottom-0")}
        >
          <span />
          <DayLines now={now} at={at} />
        </div>
      )}
      <div className="relative pt-1">{children}</div>
    </div>
  )
}

function FolderItem({
  folder,
  depth,
}: {
  readonly folder: TreeFolder<Entry>
  readonly depth: number
}) {
  const { narrow, layout, folded, fold } = useTree()
  const id = useId()
  const choice = folded(folder.path)
  if (narrow && choice !== false) return <FolderBrief folder={folder} />

  const open = !choice
  return (
    <li>
      <button
        type="button"
        data-folder={folder.path}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => fold(folder.path, open)}
        className={cn(
          rowClass,
          layoutClass[layout],
          "w-full text-left outline-none hover:bg-foreground/[0.04] focus-visible:ring-2 focus-visible:ring-ring"
        )}
      >
        <FolderName folder={folder} depth={depth} open={open} />
        {open ? null : <FolderDay folder={folder} />}
      </button>
      {open ? (
        <ul id={id} className="relative">
          {narrow ? (
            // There is no room to indent: a row says which inner folder it is in.
            folder.all.map((row) => (
              <DefinitionRow
                key={row.item.id}
                row={row}
                depth={depth + 1}
                within={folderPath(row, folder.path)}
              />
            ))
          ) : (
            <>
              {/* What the folder holds, down to its last row. */}
              <span
                aria-hidden
                style={{ left: 16 + depth * INDENT }}
                className="absolute top-0.5 bottom-2 w-px bg-border"
              />
              {folder.folders.map((inner) => (
                <FolderItem key={inner.path} folder={inner} depth={depth + 1} />
              ))}
              {folder.rows.map((row) => (
                <DefinitionRow key={row.item.id} row={row} depth={depth + 1} within={row.within} />
              ))}
            </>
          )}
        </ul>
      ) : null}
    </li>
  )
}

/** On a narrow page, what is failing or running in a folder, then how many more it holds. */
function FolderBrief({ folder }: { readonly folder: TreeFolder<Entry> }) {
  const messages = useDefinitionMessages()
  const { now, fold } = useTree()
  const eventful = folder.all.filter(({ item }) => item.state.failing || item.state.active)
  const quiet = folder.all.filter((row) => !eventful.includes(row))
  const openAll = () => fold(folder.path, false)

  return (
    <li>
      <button
        type="button"
        data-folder={folder.path}
        aria-expanded={false}
        onClick={openAll}
        className={cn(rowClass, layoutClass.narrow, "w-full text-left")}
      >
        <FolderName folder={folder} depth={0} open={false} />
      </button>
      <ul>
        {eventful.map((row) => (
          <DefinitionRow
            key={row.item.id}
            row={row}
            depth={1}
            within={folderPath(row, folder.path)}
          />
        ))}
      </ul>
      {quiet.length > 0 ? (
        <button
          type="button"
          onClick={openAll}
          aria-label={eventful.length > 0 ? undefined : messages.items(quiet.length)}
          className={cn(
            rowClass,
            layoutClass.narrow,
            "w-full gap-y-1 pt-1.5 pb-2 text-left text-muted-foreground"
          )}
        >
          {/* On its own, the folder's name above has said how many. */}
          {eventful.length > 0 ? (
            <span className="text-[0.9375rem] leading-6">{messages.more(quiet.length)}</span>
          ) : null}
          <DayTimeline
            marks={mergeMarks(quiet.flatMap((row) => row.item.day?.marks ?? []))}
            now={now}
            className={narrowDayClass}
          />
        </button>
      ) : null}
    </li>
  )
}

/** How far a level sits from the one above it, in pixels. */
const INDENT = 20

function FolderName({
  folder,
  depth,
  open,
}: {
  readonly folder: TreeFolder<Entry>
  readonly depth: number
  readonly open: boolean
}) {
  const { narrow } = useTree()
  const first = folder.all[0]?.item.icon
  // A folder of one connector carries its mark; a mixed one is a folder.
  const shared = first && folder.all.every((row) => row.item.icon?.key === first.key)
  return (
    <span
      style={{ paddingLeft: narrow ? 0 : depth * INDENT }}
      className={cn("flex h-[30px] min-w-0 items-center", narrow && "col-span-2 h-9")}
    >
      <ChevronDown
        aria-hidden
        className={cn(
          "size-4 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
          !open && "-rotate-90",
          narrow && "order-last ml-auto"
        )}
      />
      {depth === 0 && first ? (
        <span className="mr-2 flex w-5 shrink-0 justify-center">
          {shared ? first.mark : <Folder className="size-4 text-muted-foreground" />}
        </span>
      ) : (
        <span className={cn("shrink-0", narrow ? "w-0" : "w-2")} />
      )}
      <span
        className={cn(
          "truncate",
          depth === 0 ? "font-semibold" : "font-medium",
          narrow && "text-base"
        )}
      >
        {folder.name}
      </span>
      <span className="ml-2 text-xs tabular-nums text-muted-foreground">{folder.all.length}</span>
    </span>
  )
}

/** A closed folder's runs on one line, with how many of what it holds need a look. */
function FolderDay({ folder }: { readonly folder: TreeFolder<Entry> }) {
  const messages = useDefinitionMessages()
  const { now, layout } = useTree()
  const failing = folder.all.filter((row) => row.item.state.failing).length
  const active = folder.all.filter((row) => row.item.state.active)
  return (
    <>
      <DayTimeline
        marks={mergeMarks(folder.all.flatMap((row) => row.item.day?.marks ?? []))}
        now={now}
        late={active.some((row) => row.item.state.active?.late)}
      />
      <span
        className={cn(
          figureClass,
          layout === "wide" && "col-span-2",
          failing > 0 && "font-medium text-red-600 dark:text-red-400"
        )}
      >
        {failing > 0
          ? messages.failingCount(failing)
          : active.length > 0
            ? messages.runningCount(active.length)
            : null}
      </span>
    </>
  )
}

function DefinitionRow({
  row: { item, name },
  depth,
  within,
}: {
  readonly row: TreeRow<Entry>
  readonly depth: number
  readonly within?: string
}) {
  const { now, narrow, layout, openId } = useTree()
  const [params] = useSearchParams()
  const location = useLocation()
  const iconed = depth === 0 && item.icon !== undefined
  const dot = <StateDot state={item.state} />
  const open = item.id === openId
  const target = new URLSearchParams(params)
  target.set(OPEN_PARAM, item.id)
  // The way back from a panel is the list, however many rows were looked at.
  const state: ListState = openId === undefined ? { fromList: true } : location.state
  return (
    <li>
      <Link
        to={{ search: target.toString() }}
        replace={openId !== undefined}
        state={state}
        data-definition
        aria-current={open || undefined}
        title={item.id}
        className={cn(
          rowClass,
          layoutClass[layout],
          narrow && "gap-y-1 pt-1.5 pb-2",
          "scroll-mt-10 scroll-mb-4 outline-none focus-visible:ring-2 focus-visible:ring-ring",
          open
            ? "relative bg-card shadow-[0_0_0_1px_var(--border),0_1px_3px_0_rgb(0_0_0/0.06)]"
            : "hover:bg-foreground/[0.04]"
        )}
      >
        <span
          style={{ paddingLeft: narrow ? 0 : depth * INDENT }}
          className={cn("flex min-w-0 items-center", narrow ? "h-6" : "h-[30px]")}
        >
          {/* The dot takes the place of a folder's chevron. */}
          {narrow ? (
            <span className="shrink-0 has-[i]:mr-2">{dot}</span>
          ) : (
            <span className={cn("flex w-4 shrink-0 justify-center", !iconed && "mr-2")}>{dot}</span>
          )}
          {iconed ? (
            <span className="mr-2 flex w-5 shrink-0 justify-center">{item.icon?.mark}</span>
          ) : null}
          <span className={cn("truncate", narrow && "text-[0.9375rem]")}>
            {within ? <span className="text-muted-foreground">{within} / </span> : null}
            {name}
          </span>
        </span>
        {narrow ? (
          <>
            <Figures item={item} narrow />
            <DayTimeline
              marks={item.day?.marks ?? []}
              now={now}
              late={item.state.active?.late}
              className={narrowDayClass}
            />
          </>
        ) : (
          <>
            <DayTimeline marks={item.day?.marks ?? []} now={now} late={item.state.active?.late} />
            <Figures item={item} />
          </>
        )}
      </Link>
    </li>
  )
}

function StateDot({ state }: { readonly state: DefinitionState }) {
  const messages = useDefinitionMessages()
  const { settled } = useTree()
  const tone = state.failing
    ? "bg-red-600 dark:bg-red-400"
    : state.active?.late
      ? "bg-amber-500 dark:bg-amber-400"
      : state.active?.status === "running"
        ? "bg-blue-500 motion-safe:animate-pulse dark:bg-blue-400"
        : state.active
          ? "bg-foreground/30"
          : undefined
  // Ringed by the page, so a folder's line does not run into it.
  if (!tone) return null
  const dot = (
    <i
      aria-hidden
      className={cn(
        "block size-[7px] rounded-full ring-3 ring-background in-[[aria-current]]:ring-card",
        tone
      )}
    />
  )
  return settled ? (
    <>
      {dot}
      <span className="sr-only">{state.failing ? messages.failing : messages.running}</span>
    </>
  ) : (
    dot
  )
}

/** What the last two columns say: that it fails, how long it has run, or its latest run's figures. */
function Figures({ item, narrow = false }: { readonly item: Entry; readonly narrow?: boolean }) {
  const messages = useDefinitionMessages()
  const statusLabels = useRunStatusLabels()
  const locale = useLocale()
  const { now, behindMs, layout, settled } = useTree()
  const { failing, active } = item.state
  const both = cn(figureClass, narrow ? "text-sm" : layout === "wide" ? "col-span-2" : "truncate")
  const [first, second] = item.figures
  const figures = (
    <>
      {layout === "wide" ? <span className={figureClass}>{first}</span> : null}
      <span className={cn(figureClass, narrow && "text-sm")}>
        {narrow ? (item.brief ?? second) : second}
      </span>
    </>
  )

  if (settled) return figures
  if (failing) {
    return (
      <span title={item.problem} className={cn(both, "font-medium text-red-600 dark:text-red-400")}>
        {item.problem ??
          (failing.since
            ? messages.failingFor(age(now - failing.since.getTime(), locale))
            : messages.failing)}
      </span>
    )
  }
  if (active) {
    const usualMs = item.day?.usualMs
    return (
      <span
        title={
          active.late && usualMs !== undefined ? messages.usually(formatSpan(usualMs)) : undefined
        }
        className={cn(
          both,
          active.status === "running" && "font-medium text-blue-600 dark:text-blue-400",
          active.late && "text-amber-700 dark:text-amber-400"
        )}
      >
        {active.status === "running" ? (
          <>
            <span className="sr-only">{statusLabels.running} </span>
            <Elapsed since={active.since} behindMs={behindMs} />
          </>
        ) : (
          statusLabels[active.status]
        )}
      </span>
    )
  }
  if (!item.lastRanAt) return <span className={both}>{item.never}</span>

  const lastRan = new Date(item.lastRanAt)
  if (now - lastRan.getTime() > DAY_MS) {
    return (
      <span className={both}>
        {lastRan.toLocaleDateString(locale, {
          month: "short",
          day: "numeric",
          ...(now - lastRan.getTime() > 300 * DAY_MS ? { year: "numeric" } : {}),
        })}
      </span>
    )
  }
  return figures
}

/** The list while it loads: folders of names, with nothing on their day yet. */
function ListSkeleton() {
  return (
    <div aria-hidden className="flex flex-col gap-3 pt-9">
      {[4, 3, 2].map((rows) => (
        <div key={rows}>
          <div className="flex h-[30px] items-center">
            <SkeletonText className="ml-1 h-3 w-24" />
          </div>
          {["w-28", "w-40", "w-32", "w-36"].slice(0, rows).map((width) => (
            <div key={width} className="flex h-[30px] items-center justify-between">
              <SkeletonText className={cn("ml-11 h-2.5 bg-muted/70", width)} />
              <SkeletonText className="h-2.5 w-10 bg-muted/70" />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

function isWithin(folder: string, ancestor: string): boolean {
  return folder === ancestor || folder.startsWith(`${ancestor}/`)
}

function useLayout(ref: { readonly current: HTMLElement | null }): Layout {
  const [layout, setLayout] = useState<Layout>("wide")
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const measure = () => {
      const width = element.clientWidth
      // Not laid out yet, or never, as in a test.
      if (width === 0) return
      setLayout(width < NARROW_WIDTH ? "narrow" : width < MEDIUM_WIDTH ? "medium" : "wide")
    }
    measure()
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [ref])
  return layout
}
