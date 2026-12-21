import { getArtifactOptions } from "@sixb/client/hooks"
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { Bot, ChevronDown, File, LoaderCircle, Plus, X } from "lucide-react"
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { useFileName } from "../artifacts/file-source"
import { FileTypeIcon, fileTypeOf } from "../artifacts/file-type-icon"
import { HEADER_MENU_ACTION } from "../artifacts/header-parts"
import { ArtifactKindIcon } from "../artifacts/kind-icon"
import { useArtifactMessages } from "../artifacts/messages"
import { tabKeyTarget } from "../artifacts/tab-keys"
import type { ArtifactTarget, FileTarget } from "../artifacts/target"
import { type PanelTabs, type PanelTarget, panelTargetKey, tabOf } from "./artifact-tabs-state"
import {
  type ArtifactSummary,
  ThreadArtifactItems,
  useThreadArtifacts,
} from "./components/thread-artifact-items"
import { useAgentMessages } from "./i18n"

/** The tabs, and what the reader does with them. */
export interface PanelRowTabs {
  readonly state: PanelTabs
  /** The tabs that hold changes the reader has not saved, by key. */
  readonly drafts: ReadonlySet<string>
  /** The artifacts the Agent is writing now, by id. */
  readonly writing: ReadonlySet<string>
  /** A tab's element id, which names the content it controls. */
  readonly idOf: (key: string) => string
  readonly onSelect: (target: PanelTarget) => void
  readonly onClose: (key: string) => void
}

/** What a tab says of itself, whatever is in it. */
interface TabFace {
  /** Empty until it is read. */
  readonly title: string
  readonly icon: ReactNode
}

/** Draws a target by its title and icon, which each kind of target reads its own way. */
function WithFace({
  target,
  children,
}: {
  readonly target: PanelTarget
  readonly children: (face: TabFace) => ReactNode
}) {
  if (target.type === "slot") return children({ title: target.title, icon: <Bot /> })
  if (target.type === "file") return <WithFileFace target={target}>{children}</WithFileFace>
  return <WithArtifactFace target={target}>{children}</WithArtifactFace>
}

function WithArtifactFace({
  target,
  children,
}: {
  readonly target: ArtifactTarget
  readonly children: (face: TabFace) => ReactNode
}) {
  const messages = useAgentMessages().artifacts
  const { data, isError } = useQuery({
    ...getArtifactOptions({ path: { artifactId: target.artifactId } }),
    retry: false,
  })
  return children({
    title: data?.artifact.title ?? (isError ? messages.dialogTitle : ""),
    icon: data ? <ArtifactKindIcon kind={data.artifact.kind} /> : <File />,
  })
}

function WithFileFace({
  target,
  children,
}: {
  readonly target: FileTarget
  readonly children: (face: TabFace) => ReactNode
}) {
  const name = useFileName(target.source)
  return children({ title: name, icon: <FileTypeIcon type={fileTypeOf(name)} height={16} /> })
}

/**
 * The open artifacts, files and sub-agents, one tab each. One alone reads as a title: nothing to
 * switch to, nothing to mark. Tabs keep room for their name, and past that the row scrolls,
 * fading where it goes on.
 */
export function PanelTabStrip({
  tabs,
  narrow,
}: {
  readonly tabs: PanelRowTabs
  readonly narrow: boolean
}) {
  const messages = useAgentMessages().artifacts
  const { state, onSelect, onClose } = tabs
  const { ref, fade, measure, reveal } = useTabScroll(state.shown)
  const alone = state.tabs.length === 1

  // biome-ignore lint/correctness/useExhaustiveDependencies: a tab added or closed moves it.
  useLayoutEffect(reveal, [state.shown, state.tabs, narrow])

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault()
      if (state.shown) onClose(state.shown)
      return
    }
    const index = state.tabs.findIndex((tab) => panelTargetKey(tab) === state.shown)
    const to = tabKeyTarget(event.key, index, state.tabs.length)
    const next = to === null ? undefined : state.tabs[to]
    if (!next) return
    event.preventDefault()
    onSelect(next)
    document.getElementById(tabs.idOf(panelTargetKey(next)))?.focus()
  }

  return (
    <div
      ref={ref}
      role="tablist"
      aria-label={messages.tabs}
      onKeyDown={onKeyDown}
      onScroll={measure}
      onWheel={(event) => {
        // A wheel that only turns up and down moves the row, which goes nowhere else.
        if (event.deltaX === 0) event.currentTarget.scrollLeft += event.deltaY
      }}
      style={fade ? { maskImage: fade } : undefined}
      className="flex min-w-0 items-center gap-0.5 overflow-x-auto overscroll-x-contain scrollbar-none"
    >
      {state.tabs.map((target) => {
        const key = panelTargetKey(target)
        return (
          <WithFace key={key} target={target}>
            {(face) => (
              <PanelTab
                id={tabs.idOf(key)}
                face={face}
                shown={state.shown === key}
                alone={alone}
                narrow={narrow}
                unread={state.unread.has(key)}
                draft={tabs.drafts.has(key)}
                writing={target.type === "artifact" && tabs.writing.has(target.artifactId)}
                onSelect={() => onSelect(target)}
                onClose={() => onClose(key)}
              />
            )}
          </WithFace>
        )
      })}
    </div>
  )
}

const PEEK = 30
const FADE = 26

function shownTab(row: HTMLElement): HTMLElement | null {
  return row.querySelector<HTMLElement>('[data-tab][data-shown="true"]')
}

/**
 * Keeps the tab on show in view, with a little of its neighbour to say there is more, and gives the
 * mask that fades the ends where the row goes on past its edge.
 */
function useTabScroll(shown: string | null) {
  const ref = useRef<HTMLDivElement>(null)
  const [fade, setFade] = useState<string | null>(null)

  const measure = useCallback(() => {
    const row = ref.current
    if (!row) return
    const start = row.scrollLeft > 1
    const end = row.scrollLeft + row.clientWidth < row.scrollWidth - 1
    setFade(
      start || end
        ? `linear-gradient(90deg, ${start ? `transparent, #000 ${FADE}px` : "#000"}, ${end ? `#000 calc(100% - ${FADE}px), transparent` : "#000"})`
        : null
    )
  }, [])

  const reveal = useCallback(() => {
    const row = ref.current
    const tab = row && shownTab(row)
    if (tab) {
      const start = tab.offsetLeft - row.offsetLeft
      const end = start + tab.offsetWidth
      if (start < row.scrollLeft + PEEK) row.scrollLeft = start - PEEK
      else if (end > row.scrollLeft + row.clientWidth - PEEK) {
        row.scrollLeft = end - row.clientWidth + PEEK
      }
    }
    measure()
  }, [measure])

  // The actions of the tab on show sit beside the row, and take room from it once they are known,
  // as its title does in the row.
  // biome-ignore lint/correctness/useExhaustiveDependencies: another tab on show is another element.
  useLayoutEffect(() => {
    const row = ref.current
    if (!row || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(reveal)
    observer.observe(row)
    const tab = shownTab(row)
    if (tab) observer.observe(tab)
    return () => observer.disconnect()
  }, [reveal, shown])

  return { ref, fade, measure, reveal }
}

/**
 * One tab. Its icon turns while the Agent writes what is in it, and carries a dot once it wrote
 * something the reader has not seen. A draft not saved yet shows as a dot where Close is.
 */
function PanelTab({
  id,
  face,
  shown,
  alone,
  narrow,
  unread,
  draft,
  writing,
  onSelect,
  onClose,
}: {
  readonly id: string
  readonly face: TabFace
  readonly shown: boolean
  readonly alone: boolean
  readonly narrow: boolean
  readonly unread: boolean
  readonly draft: boolean
  readonly writing: boolean
  readonly onSelect: () => void
  readonly onClose: () => void
}) {
  const messages = useAgentMessages().artifacts
  const edit = useArtifactMessages().edit

  return (
    <div
      data-tab=""
      data-shown={shown}
      role="presentation"
      className={cn(
        "group/tab relative flex h-[30px] items-center rounded-lg transition-[background-color,color] duration-100 motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-left-2",
        alone
          ? "max-w-[340px] min-w-0 text-foreground"
          : cn(
              "max-w-[236px]",
              shown
                ? "bg-[color-mix(in_oklab,var(--foreground)_7.5%,var(--background))] text-foreground"
                : "hover:bg-foreground/[0.035] hover:text-foreground",
              !shown && (unread ? "text-foreground" : "text-muted-foreground"),
              narrow
                ? shown
                  ? "min-w-36 shrink-[.3]"
                  : "min-w-[98px]"
                : shown
                  ? "min-w-39 shrink-0"
                  : "min-w-28"
            )
      )}
    >
      <button
        type="button"
        role="tab"
        id={id}
        aria-selected={shown}
        aria-controls={`${id}-content`}
        tabIndex={shown ? 0 : -1}
        title={face.title || undefined}
        onClick={(event) => {
          // Clicked, not chosen by key: the keyboard is for what is in the tab.
          if (event.detail > 0 && !shown) letGoOfFocus()
          onSelect()
        }}
        onMouseDown={(event) => {
          // A middle press would start the browser's own scrolling, and a press on the tab already on
          // show would take the keyboard from what is in it.
          if (event.button === 1 || shown) event.preventDefault()
        }}
        onAuxClick={(event) => {
          if (event.button === 1) onClose()
        }}
        className={cn(
          "flex h-full min-w-0 flex-1 items-center gap-[7px] overflow-hidden rounded-lg pl-[9px] text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          !alone && (shown || draft) ? "pr-[34px]" : "pr-[18px]"
        )}
      >
        <span className="relative flex size-[15px] shrink-0 items-center justify-center [&_svg]:size-[15px] [&_svg]:stroke-[1.75]">
          {writing ? (
            <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
          ) : (
            face.icon
          )}
          <span
            aria-hidden="true"
            className={cn(
              "absolute -top-[3px] -right-1 size-1.5 scale-0 rounded-full bg-foreground shadow-[0_0_0_1.75px_var(--background)] transition-transform duration-200 motion-reduce:transition-none",
              unread && "scale-100"
            )}
          />
        </span>
        {face.title ? (
          // The last of the box is padding when the title fits, and the title's fade when not.
          <span
            className={cn(
              "-mr-[18px] min-w-0 overflow-hidden pr-[18px] leading-5 whitespace-nowrap [mask-image:linear-gradient(90deg,#000_calc(100%-18px),transparent_calc(100%-4px))]",
              alone ? "text-sm font-medium" : cn("text-[13px]", shown && "font-medium"),
              !alone &&
                !shown &&
                !draft &&
                "group-hover/tab:[mask-image:linear-gradient(90deg,#000_calc(100%-44px),transparent_calc(100%-24px))]"
            )}
          >
            {face.title}
          </span>
        ) : (
          <span className="h-3 w-24 animate-pulse rounded bg-muted motion-reduce:animate-none" />
        )}
        {unread ? <span className="sr-only">, {messages.changed}</span> : null}
        {draft ? <span className="sr-only">, {edit.unsaved}</span> : null}
      </button>
      {alone ? null : (
        <button
          type="button"
          tabIndex={-1}
          aria-label={messages.closeTab(face.title)}
          onClick={onClose}
          className={cn(
            "group/close absolute top-1.5 right-1.5 grid size-[18px] place-items-center rounded-[5px] text-muted-foreground opacity-0 outline-none transition-[opacity,background-color,color] duration-100 group-hover/tab:opacity-100 hover:bg-foreground/10 hover:text-foreground [&_svg]:size-[13px]",
            (shown || draft) && "opacity-100"
          )}
        >
          {draft ? (
            <span
              aria-hidden="true"
              className="absolute size-[7px] rounded-full bg-foreground group-hover/close:hidden"
            />
          ) : null}
          <X
            className={cn(draft && "opacity-0 group-hover/close:opacity-100")}
            aria-hidden="true"
          />
        </button>
      )}
    </div>
  )
}

/** Leaves focus nowhere, for the content of the tab about to show to take. */
function letGoOfFocus() {
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
}

/** Opens another of the conversation's artifacts; those open already are checked. */
export function OpenAnotherMenu({
  threadId,
  state,
  withGallery,
  onOpen,
}: {
  readonly threadId: string
  readonly state: PanelTabs
  readonly withGallery: boolean
  readonly onOpen: (target: ArtifactTarget) => void
}) {
  const messages = useAgentMessages().artifacts
  const artifacts = useThreadArtifacts(threadId)
  if (artifacts.length === 0) return null

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={messages.add}
        title={messages.add}
        className={cn(HEADER_MENU_ACTION, "size-[30px] [&_svg]:size-4")}
      >
        <Plus aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={6} collisionPadding={8} className="w-72">
        <DropdownMenuLabel>{messages.inConversation}</DropdownMenuLabel>
        <ThreadArtifactItems
          artifacts={artifacts}
          onOpen={onOpen}
          withGallery={withGallery}
          openIds={openArtifactIds(state)}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function openArtifactIds(state: PanelTabs): ReadonlySet<string> {
  return new Set(state.tabs.flatMap((tab) => (tab.type === "artifact" ? [tab.artifactId] : [])))
}

/**
 * The row's tabs on a phone, which has no room for them: the title of the one on show, which opens
 * the others from the bottom of the screen, then the rest of the conversation's artifacts.
 */
export function PanelTabSwitcher({
  tabs,
  threadId,
  onOpen,
}: {
  readonly tabs: PanelRowTabs
  readonly threadId: string | undefined
  readonly onOpen: (target: ArtifactTarget) => void
}) {
  const messages = useAgentMessages().artifacts
  const { state } = tabs
  const [open, setOpen] = useState(false)
  const openIds = openArtifactIds(state)
  const others = useThreadArtifacts(threadId).filter((artifact) => !openIds.has(artifact.id))
  const shown = tabOf(state, state.shown)
  if (!shown) return null

  const switches = state.tabs.length + others.length > 1
  const unread = state.unread.size > 0
  const choose = (target: PanelTarget) => {
    setOpen(false)
    tabs.onSelect(target)
  }

  return (
    <>
      <WithFace target={shown}>
        {(face) => (
          <button
            type="button"
            disabled={!switches}
            aria-haspopup={switches ? "dialog" : undefined}
            aria-label={face.title || messages.tabs}
            onClick={() => setOpen(true)}
            className="flex h-9 min-w-0 items-center gap-1.5 rounded-lg px-2 text-[15px] font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="min-w-0 truncate">{face.title}</span>
            {switches ? (
              <span className="relative shrink-0">
                <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
                {unread ? (
                  <span
                    aria-hidden="true"
                    className="absolute -top-0.5 -right-1 size-1.5 rounded-full bg-foreground"
                  />
                ) : null}
              </span>
            ) : null}
          </button>
        )}
      </WithFace>
      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerContent>
          <DrawerTitle className="sr-only">{messages.tabs}</DrawerTitle>
          <DrawerDescription className="sr-only">{messages.dialogDescription}</DrawerDescription>
          <div className="overflow-y-auto overscroll-contain px-3 pt-2 pb-5">
            <SwitcherList label={messages.tabs}>
              {state.tabs.map((target) => {
                const key = panelTargetKey(target)
                return (
                  <WithFace key={key} target={target}>
                    {(face) => (
                      <SwitcherRow
                        face={face}
                        current={key === state.shown}
                        unread={state.unread.has(key)}
                        onSelect={() => choose(target)}
                        // Closing the one on show moves to its neighbour: the sheet stays for more.
                        onClose={() => {
                          if (state.tabs.length === 1 || tabs.drafts.has(key)) setOpen(false)
                          tabs.onClose(key)
                        }}
                      />
                    )}
                  </WithFace>
                )
              })}
            </SwitcherList>
            {others.length > 0 ? (
              <SwitcherList label={messages.inConversation}>
                {others.map((artifact) => (
                  <SwitcherRow
                    key={artifact.id}
                    face={summaryFace(artifact)}
                    onSelect={() => {
                      setOpen(false)
                      onOpen({ type: "artifact", artifactId: artifact.id })
                    }}
                  />
                ))}
              </SwitcherList>
            ) : null}
          </div>
        </DrawerContent>
      </Drawer>
    </>
  )
}

function summaryFace(artifact: ArtifactSummary): TabFace {
  return { title: artifact.title, icon: <ArtifactKindIcon kind={artifact.kind} /> }
}

function SwitcherList({
  label,
  children,
}: {
  readonly label: string
  readonly children: ReactNode
}) {
  return (
    <section aria-label={label} className="pt-2 first:pt-0">
      <h3 className="px-3 pt-2 pb-1 text-[13px] font-medium text-muted-foreground">{label}</h3>
      <ul>{children}</ul>
    </section>
  )
}

function SwitcherRow({
  face,
  current = false,
  unread = false,
  onSelect,
  onClose,
}: {
  readonly face: TabFace
  readonly current?: boolean
  readonly unread?: boolean
  readonly onSelect: () => void
  readonly onClose?: () => void
}) {
  const messages = useAgentMessages().artifacts
  return (
    <li
      className={cn(
        "flex min-h-12 items-center rounded-xl active:bg-foreground/[0.05]",
        current && "bg-foreground/[0.06]"
      )}
    >
      <button
        type="button"
        aria-current={current || undefined}
        onClick={onSelect}
        className={cn(
          "flex min-h-12 min-w-0 flex-1 items-center gap-3 px-3 text-left text-base text-foreground outline-none [&_svg]:size-[18px] [&_svg]:stroke-[1.75]",
          current && "font-medium"
        )}
      >
        <span className="relative flex size-5 shrink-0 items-center justify-center text-muted-foreground">
          {face.icon}
          {unread ? (
            <span
              aria-hidden="true"
              className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-foreground"
            />
          ) : null}
        </span>
        <span className="min-w-0 truncate">{face.title}</span>
        {unread ? <span className="sr-only">, {messages.changed}</span> : null}
      </button>
      {onClose ? (
        <button
          type="button"
          aria-label={messages.closeTab(face.title)}
          onClick={onClose}
          className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none active:bg-foreground/[0.06] [&_svg]:size-[18px]"
        >
          <X aria-hidden="true" />
        </button>
      ) : null}
    </li>
  )
}
