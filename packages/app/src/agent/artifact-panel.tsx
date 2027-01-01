import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  TooltipProvider,
} from "@sixb/ui/components"
import { useIsMobile } from "@sixb/ui/hooks"
import { cn } from "@sixb/ui/lib/utils"
import { ArrowLeft, ChevronLeft, X } from "lucide-react"
import {
  createContext,
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react"
import { createPortal } from "react-dom"
import { HeaderButton, type ViewerChrome } from "../artifacts/header-parts"
import { useArtifactMessages } from "../artifacts/messages"
import { ArtifactReferencesProvider } from "../artifacts/references/references"
import { type ArtifactTarget, artifactTargetHref } from "../artifacts/target"
import { type AgentDraft, AgentDraftContext, ArtifactShownContext } from "../artifacts/view-context"
import { Viewer } from "../artifacts/viewer"
import {
  OpenAnotherMenu,
  type PanelRowTabs,
  PanelTabStrip,
  PanelTabSwitcher,
} from "./artifact-panel-row"
import { type ArtifactPanelPresentation, artifactPanelPresentation } from "./artifact-panel-state"
import {
  announceTab,
  closeTab,
  drawnTabs,
  hideTabs,
  type PanelTarget,
  panelTargetKey,
  retargetTab,
  showTab,
  type SlotTarget,
  tabOf,
} from "./artifact-tabs-state"
import { ArtifactWorkspace } from "./artifact-workspace"
import { useAgentMessages } from "./i18n"
import { usePanelTabs } from "./use-panel-tabs"

export interface ArtifactPanelValue {
  /** What is on show, or null while the panel is hidden or empty. */
  readonly openTarget: PanelTarget | null
  /** Its identity, or null when nothing is on show. */
  readonly openKey: string | null
  /** Shows a target in its own tab, a new one beside the reader's when it has none. */
  readonly open: (target: PanelTarget) => void
  /** Gives a tab another target of the same thing, without showing it. */
  readonly retarget: (target: PanelTarget) => void
  /**
   * Says the Agent wrote a target the reader is not looking at: it waits in a tab, marked, where
   * the panel has a row of them.
   */
  readonly announce: (target: PanelTarget) => void
  /** Says which artifacts the Agent is writing now, by id. */
  readonly setWriting: (artifactIds: ReadonlySet<string>) => void
  /** Where the panel opens: beside the conversation, over the app, or as a dialog. */
  readonly presentation: ArtifactPanelPresentation
  /** The element each slot renders into, by the slot's id, while the panel draws it. */
  readonly slotHosts: ReadonlyMap<string, HTMLElement>
}

const ArtifactPanelContext = createContext<ArtifactPanelValue | null>(null)

/** The artifact panel of the conversation around it, when there is one. */
export function useArtifactPanel(): ArtifactPanelValue | null {
  return useContext(ArtifactPanelContext)
}

export interface ArtifactPanelRootProps {
  readonly children: ReactNode
  /** The conversation is narrow: open artifacts in a dialog, or over `overlayHost` when given. */
  readonly compact?: boolean
  /** Use the resizable panel beside the conversation even when compact. */
  readonly split?: boolean
  /** Where the dock's canvas goes, beside it over the app. */
  readonly overlayHost?: HTMLElement | null
  /** The conversation: each has its own tabs, and comes back to them. */
  readonly scopeKey: string
  /** The conversation's thread, whose other artifacts the panel's `+` opens. */
  readonly threadId?: string
  readonly routeTarget?: ArtifactTarget | null
  readonly onRouteTargetChange?: (
    target: ArtifactTarget | null,
    options?: { readonly replace?: boolean }
  ) => void
  /** Offer each artifact's own page, to open or to copy a link to. Off for an observer. */
  readonly pageLinks?: boolean
  /**
   * Puts words in the conversation's input, as an artifact asks the Agent something: the panel
   * hides when it covers the conversation, so the reader sees them there. None for an observer.
   */
  readonly onAgentDraft?: (draft: AgentDraft) => void
}

/** Confirms dropping what a tab's reader has not saved, then goes on. */
type AskToDrop = (then: () => void) => void

const NONE: ReadonlySet<string> = new Set()

/**
 * Shows artifacts and files beside the conversation, a tab each. With `onRouteTargetChange`, the
 * artifact on show lives in the page's URL so reloads and shared links land on it; a file stays
 * local, since a message file has no address of its own, and so do the other tabs.
 */
export function ArtifactPanelRoot({
  children,
  compact = false,
  split = false,
  overlayHost,
  scopeKey,
  threadId,
  routeTarget = null,
  onRouteTargetChange,
  pageLinks = true,
  onAgentDraft,
}: ArtifactPanelRootProps) {
  const messages = useAgentMessages().artifacts
  const idPrefix = useId()
  const isMobile = useIsMobile()
  const presentation = artifactPanelPresentation({
    compact,
    isMobile,
    hasCanvas: Boolean(overlayHost),
    split,
  })
  const presentationRef = useRef(presentation)
  presentationRef.current = presentation

  const { state, target, current, update, go } = usePanelTabs({
    scopeKey,
    routeTarget,
    onRouteTargetChange,
    // Restore side-by-side panels and dock canvases automatically; never auto-pop a blocking modal.
    restoresShown: presentation !== "dialog",
  })
  const [writing, putWriting] = useState<ReadonlySet<string>>(NONE)
  const [slotHosts, setSlotHosts] = useState<ReadonlyMap<string, HTMLElement>>(() => new Map())
  const draftsRef = useRef(new Map<string, AskToDrop>())
  const [drafts, setDrafts] = useState<ReadonlySet<string>>(NONE)
  const [revealCount, reveal] = useReducer((count: number) => count + 1, 0)
  const openerRef = useRef<HTMLElement | null>(null)
  /** Whether the reader last used the panel by key, which then goes on from the row of tabs. */
  const byKeyRef = useRef(false)

  // Another conversation starts these over.
  useLayoutEffect(() => {
    openerRef.current = null
    putWriting(NONE)
  }, [scopeKey])

  const select = useCallback((next: PanelTarget) => go(showTab(current(), next)), [go, current])

  const open = useCallback(
    (next: PanelTarget) => {
      const active = typeof document === "undefined" ? null : document.activeElement
      // A move within the panel keeps where focus returns: what was clicked there goes next.
      if (!(active instanceof HTMLElement && active.closest("[data-artifact-panel]"))) {
        openerRef.current = active instanceof HTMLElement ? active : null
      }
      // Asked for as a whole, an artifact comes back at the part the reader left it on.
      const held = tabOf(current(), panelTargetKey(next))
      const part = held?.type === "artifact" ? held.part : undefined
      select(next.type === "artifact" && !next.part && part ? { ...next, part } : next)
      reveal()
    },
    [select, current]
  )

  const returnFocus = useCallback(() => {
    const opener = openerRef.current
    openerRef.current = null
    if (opener?.isConnected) queueMicrotask(() => opener.focus())
  }, [])

  /** Hides the panel, its tabs kept. */
  const hide = useCallback(() => {
    // A dialog draws nothing while it is closed, so a draft in it would be gone.
    const [draft] = presentationRef.current === "dialog" ? draftsRef.current : []
    if (draft) {
      const [key, ask] = draft
      const held = tabOf(current(), key)
      if (held) select(held)
      ask(() => {
        draftsRef.current.delete(key)
        hide()
      })
      return
    }
    go(hideTabs(current()))
    returnFocus()
  }, [go, current, select, returnFocus])

  /** Closes a tab for good, whatever it holds. */
  const drop = useCallback(
    (key: string) => {
      draftsRef.current.delete(key)
      const wasShown = current().shown === key
      const next = closeTab(current(), key)
      go(next)
      if (!wasShown) return
      if (next.shown === null) returnFocus()
      else if (byKeyRef.current) {
        document.getElementById(tabElementId(idPrefix, next.shown))?.focus()
      }
    },
    [go, current, returnFocus, idPrefix]
  )

  /** Closes a tab, asking first about a draft in it, over the draft itself. */
  const close = useCallback(
    (key: string) => {
      const ask = draftsRef.current.get(key)
      if (!ask) return drop(key)
      const held = tabOf(current(), key)
      if (held) select(held)
      ask(() => drop(key))
    },
    [drop, current, select]
  )

  /** The panel's own close: the last tab goes with it, several stay for the reader's return. */
  const dismiss = useCallback(() => {
    const { tabs, shown } = current()
    if (tabs.length === 1 && shown !== null) close(shown)
    else hide()
  }, [close, current, hide])

  /** A tab went to another version or part, whether or not the reader is still on it. */
  const retarget = useCallback(
    (next: PanelTarget) => {
      if (current().shown === panelTargetKey(next)) select(next)
      else update(retargetTab(current(), next))
    },
    [select, update, current]
  )

  const announce = useCallback(
    (next: PanelTarget) =>
      update(announceTab(current(), next, presentationRef.current !== "dialog")),
    [update, current]
  )

  const setWriting = useCallback(
    (next: ReadonlySet<string>) =>
      putWriting((held) => (held.size === 0 && next.size === 0 ? held : next)),
    []
  )

  const onDraft = useCallback((key: string, ask: AskToDrop | null) => {
    if (ask) draftsRef.current.set(key, ask)
    else draftsRef.current.delete(key)
    setDrafts(new Set(draftsRef.current.keys()))
  }, [])

  const onSlotHost = useCallback((id: string, element: HTMLElement | null) => {
    setSlotHosts((current) => {
      const next = new Map(current)
      if (element) next.set(id, element)
      else next.delete(id)
      return next
    })
  }, [])

  const value = useMemo<ArtifactPanelValue>(
    () => ({
      openTarget: target,
      openKey: target ? panelTargetKey(target) : null,
      open,
      retarget,
      announce,
      setWriting,
      presentation,
      slotHosts,
    }),
    [target, open, retarget, announce, setWriting, presentation, slotHosts]
  )

  const frame =
    state.tabs.length > 0 ? (
      <PanelFrame
        tabs={{
          state,
          drafts,
          writing,
          idOf: (key) => tabElementId(idPrefix, key),
          onSelect: select,
          onClose: close,
        }}
        phone={isMobile}
        threadId={threadId}
        pageLinks={pageLinks}
        onOpen={open}
        onDismiss={dismiss}
        onRetarget={retarget}
        onDrop={drop}
        onDraft={onDraft}
        onSlotHost={onSlotHost}
        byKeyRef={byKeyRef}
      />
    ) : null

  const agentDraft = useMemo(
    () =>
      onAgentDraft
        ? (draft: AgentDraft) => {
            onAgentDraft(draft)
            if (presentation !== "panel") hide()
          }
        : null,
    [onAgentDraft, presentation, hide]
  )

  return (
    <ArtifactPanelContext.Provider value={value}>
      <AgentDraftContext.Provider value={agentDraft}>
        {/* A stable parent keeps composer drafts and scroll position across dock and page. */}
        <ArtifactWorkspace
          idPrefix={idPrefix}
          revealKey={
            presentation === "panel" && target ? `${panelTargetKey(target)}:${revealCount}` : null
          }
          viewer={presentation === "panel" ? frame : null}
        >
          {/* An artifact a reply shows or links to opens here, beside the conversation. */}
          <ArtifactReferencesProvider open={open}>{children}</ArtifactReferencesProvider>
        </ArtifactWorkspace>
        <Dialog
          open={presentation === "dialog" && target !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) dismiss()
          }}
        >
          <DialogContent
            showCloseButton={false}
            // A phone gives an artifact the whole screen, as its own page does.
            data-fullscreen={isMobile ? "" : undefined}
            onOpenAutoFocus={isMobile ? focusDialog : undefined}
            onEscapeKeyDown={leaveEscapeToDeck}
            className="flex h-[calc(100dvh-1rem)] max-h-none w-[calc(100vw-1rem)] max-w-none flex-col gap-0 overflow-hidden rounded-xl p-0 sm:h-[min(88vh,56rem)] sm:w-[min(92vw,72rem)] sm:max-w-[min(92vw,72rem)]"
          >
            <DialogTitle className="sr-only">{messages.dialogTitle}</DialogTitle>
            <DialogDescription className="sr-only">{messages.dialogDescription}</DialogDescription>
            {presentation === "dialog" ? frame : null}
          </DialogContent>
        </Dialog>
        {presentation === "canvas" && overlayHost && frame
          ? createPortal(
              // Hidden, it stays drawn, as the panel does: showing it again finds it as it was.
              <section
                role="dialog"
                aria-modal="false"
                aria-label={messages.dialogTitle}
                aria-describedby={`${idPrefix}-canvas-description`}
                aria-hidden={!target}
                inert={!target}
                className={cn(
                  "flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl",
                  target
                    ? "pointer-events-auto motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-right-2 motion-safe:duration-200"
                    : "invisible"
                )}
              >
                <p id={`${idPrefix}-canvas-description`} className="sr-only">
                  {messages.canvasDescription}
                </p>
                {frame}
              </section>,
              overlayHost
            )
          : null}
      </AgentDraftContext.Provider>
    </ArtifactPanelContext.Provider>
  )
}

function tabElementId(idPrefix: string, key: string): string {
  return `${idPrefix}-tab-${key}`
}

/** Under this width, the row folds Share into More and lets its tabs narrow further. */
const NARROW_ROW = 500

/**
 * The panel: one row, with the tabs on its left and what the reader does with the one on show on
 * its right, over the content of the tabs drawn. Those the reader left stay drawn under it.
 */
function PanelFrame({
  tabs,
  phone,
  threadId,
  pageLinks,
  onOpen,
  onDismiss,
  onRetarget,
  onDrop,
  onDraft,
  onSlotHost,
  byKeyRef,
}: {
  readonly tabs: PanelRowTabs
  readonly phone: boolean
  readonly threadId: string | undefined
  readonly pageLinks: boolean
  readonly onOpen: (target: PanelTarget) => void
  readonly onDismiss: () => void
  readonly onRetarget: (target: PanelTarget) => void
  readonly onDrop: (key: string) => void
  readonly onDraft: (key: string, ask: AskToDrop | null) => void
  readonly onSlotHost: (id: string, element: HTMLElement | null) => void
  readonly byKeyRef: RefObject<boolean>
}) {
  const messages = useAgentMessages().artifacts
  const { back } = useArtifactMessages().viewer
  const row = useRef<HTMLElement>(null)
  const [actions, setActions] = useState<HTMLElement | null>(null)
  const [narrow, setNarrow] = useState(false)

  useLayoutEffect(() => {
    const element = row.current
    if (!element || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      // A hidden panel has no width of its own to go by.
      if (element.offsetWidth > 0) setNarrow(element.offsetWidth <= NARROW_ROW)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  return (
    <TooltipProvider delayDuration={400}>
      <div
        data-artifact-panel=""
        onPointerDownCapture={() => {
          byKeyRef.current = false
        }}
        onKeyDownCapture={() => {
          byKeyRef.current = true
        }}
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background"
      >
        <header
          ref={row}
          className={cn(
            "@container relative z-10 flex shrink-0 items-center gap-0.5 border-b border-border/60",
            // Full screen on a phone, the row is as the header of an artifact's page.
            phone ? "h-13 px-2.5" : "h-12 px-2"
          )}
        >
          {phone ? (
            <>
              <HeaderButton label={back} onClick={onDismiss}>
                <ArrowLeft />
              </HeaderButton>
              <PanelTabSwitcher tabs={tabs} threadId={threadId} onOpen={onOpen} />
            </>
          ) : (
            <>
              <PanelTabStrip tabs={tabs} narrow={narrow} />
              {threadId ? (
                <OpenAnotherMenu
                  threadId={threadId}
                  state={tabs.state}
                  withGallery={pageLinks}
                  onOpen={onOpen}
                />
              ) : null}
            </>
          )}
          <div ref={setActions} className="ml-auto flex shrink-0 items-center gap-0.5 pl-1" />
          {phone ? null : (
            <HeaderButton label={messages.close} onClick={onDismiss}>
              <X />
            </HeaderButton>
          )}
        </header>
        <div className="relative isolate min-h-0 flex-1">
          {drawnTabs(tabs.state, tabs.drafts).map((target) => {
            const key = panelTargetKey(target)
            return (
              <PanelTabContent
                key={key}
                id={tabs.idOf(key)}
                target={target}
                shown={tabs.state.shown === key}
                actions={actions}
                // A phone's row holds one title, which leaves Share its room.
                narrow={narrow && !phone}
                fullScreen={phone}
                pageLinks={pageLinks}
                onOpen={onOpen}
                onRetarget={onRetarget}
                onDrop={onDrop}
                onDraft={onDraft}
                onSlotHost={onSlotHost}
              />
            )
          })}
        </div>
      </div>
    </TooltipProvider>
  )
}

/**
 * What is in a tab. Left, it stays drawn at its size, out of sight and out of reach, so its place,
 * its selection and its draft are there on the way back.
 */
const PanelTabContent = memo(function PanelTabContent({
  id,
  target,
  shown,
  actions,
  narrow,
  fullScreen,
  pageLinks,
  onOpen,
  onRetarget,
  onDrop,
  onDraft,
  onSlotHost,
}: {
  readonly id: string
  readonly target: PanelTarget
  readonly shown: boolean
  readonly actions: HTMLElement | null
  readonly narrow: boolean
  /** The panel has the whole screen already: no full page to open. */
  readonly fullScreen: boolean
  readonly pageLinks: boolean
  readonly onOpen: (target: PanelTarget) => void
  readonly onRetarget: (target: PanelTarget) => void
  readonly onDrop: (key: string) => void
  readonly onDraft: (key: string, ask: AskToDrop | null) => void
  readonly onSlotHost: (id: string, element: HTMLElement | null) => void
}) {
  const key = panelTargetKey(target)
  const element = useRef<HTMLDivElement>(null)
  const focusedRef = useRef<HTMLElement | null>(null)
  const draft = useCallback((ask: AskToDrop | null) => onDraft(key, ask), [onDraft, key])
  const fullPageHref =
    target.type === "artifact" && pageLinks && !fullScreen ? artifactTargetHref(target) : null
  const chrome = useMemo<ViewerChrome>(
    () => ({
      tab: {
        actions: shown ? actions : null,
        narrow,
        onDraft: draft,
        onDeleted: () => onDrop(key),
        withoutPageLink: !pageLinks,
      },
      ...(fullPageHref ? { fullPageHref } : {}),
    }),
    [shown, actions, narrow, draft, onDrop, key, fullPageHref, pageLinks]
  )

  // Back in a tab, the keyboard goes on where it was: in the cell, or the words, last worked on.
  // Focus held elsewhere stays there, and a touch would raise the on-screen keyboard.
  useLayoutEffect(() => {
    if (!shown || document.activeElement !== document.body) return
    if (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches) return
    focusedRef.current?.focus({ preventScroll: true })
  }, [shown])

  // What plays stops once the reader leaves it.
  useEffect(() => {
    if (shown) return
    for (const media of element.current?.querySelectorAll("video, audio") ?? []) {
      if (media instanceof HTMLMediaElement) media.pause()
    }
  }, [shown])

  return (
    <div
      ref={element}
      role="tabpanel"
      onFocusCapture={({ target: focused }) => {
        // A menu or a dialog the content opens is drawn elsewhere, and gone by then.
        if (element.current?.contains(focused)) focusedRef.current = focused
      }}
      id={`${id}-content`}
      aria-labelledby={id}
      aria-hidden={!shown}
      inert={!shown}
      className={cn("absolute inset-0 bg-background", shown ? "z-[1]" : "invisible")}
    >
      <ArtifactShownContext.Provider value={shown}>
        {target.type === "slot" ? (
          <SlotContent target={target} onSlotHost={onSlotHost} />
        ) : (
          <Viewer
            target={target}
            onTargetChange={onRetarget}
            onOpenReference={onOpen}
            chrome={chrome}
          />
        )}
      </ArtifactShownContext.Provider>
    </div>
  )
})

/** A slot's step back, when it has one, over the element the slot renders into. */
function SlotContent({
  target: { id, back },
  onSlotHost,
}: {
  readonly target: SlotTarget
  readonly onSlotHost: (id: string, element: HTMLElement | null) => void
}) {
  const host = useCallback(
    (element: HTMLElement | null) => onSlotHost(id, element),
    [onSlotHost, id]
  )
  return (
    <div className="flex h-full min-h-0 flex-col">
      {back ? (
        <button
          type="button"
          onClick={back.onBack}
          className="mt-2 ml-3 flex h-8 w-fit shrink-0 items-center gap-1 rounded-lg pr-2.5 pl-1.5 text-[13px] text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronLeft className="size-4" aria-hidden="true" />
          {back.label}
        </button>
      ) : null}
      <div
        ref={host}
        data-agent-slot=""
        className={cn(
          "scrollbar-thin min-h-0 flex-1 overflow-y-auto px-5 pb-6",
          back ? "pt-1" : "pt-3"
        )}
      />
    </div>
  )
}

/** Opens on the dialog itself: the back arrow, its first control, would show its tooltip. */
function focusDialog(event: Event): void {
  event.preventDefault()
  if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus()
}

/**
 * Escape in a deck's overview or presentation takes the deck back to its slide; only then does it
 * close the dialog. The dialog hears Escape first, on the document, before the deck does.
 */
export function leaveEscapeToDeck(event: KeyboardEvent): void {
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest('[data-deck-mode]:not([data-deck-mode="slide"])')) event.preventDefault()
}
