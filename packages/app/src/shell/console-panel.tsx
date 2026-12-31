import { useIsMobile } from "@sixb/ui/hooks"
import { ChevronLeft, X } from "lucide-react"
import { createContext, type ReactNode, useContext, useEffect, useRef } from "react"
import { createPortal } from "react-dom"
import { useAppMessages } from "../locale"
import { CopyButton } from "../pages/section-ui"
import { appScroller } from "./phone/routes"

/** Where the Console's frame puts a page's panel: beside the page's own scroller. */
export const ConsolePanelSlot = createContext<HTMLElement | null>(null)

/**
 * What a page of the Console shows about one of its rows: beside the page, over it where that
 * would leave the page too little room, and a screen of its own on a phone. Escape closes it. Give
 * each row's panel a key of its own, so another row's opens at its top.
 */
export function ConsolePanel({
  label,
  onClose,
  children,
}: {
  readonly label: string
  readonly onClose: () => void
  readonly children: ReactNode
}) {
  const slot = useContext(ConsolePanelSlot)
  const isMobile = useIsMobile()
  const messages = useAppMessages()
  const ref = useRef<HTMLElement>(null)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isKeyTaken(event)) onClose()
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [onClose])

  // It covers the page on a phone, which then neither scrolls nor takes the focus behind it.
  useEffect(() => {
    const page = isMobile ? appScroller() : null
    if (!page) return
    page.inert = true
    return () => {
      page.inert = false
    }
  }, [isMobile])

  // It opens with the focus: what it holds is next after its row, not after all the others. The page
  // gives the focus back to the row (`useRowKeys`).
  useEffect(() => {
    if (!isDialogOpen()) ref.current?.focus({ preventScroll: true })
  }, [])

  const panel = (
    <aside
      ref={ref}
      tabIndex={-1}
      aria-label={label}
      className="absolute inset-y-0 right-0 z-[35] w-[23.5rem] overflow-y-auto overscroll-contain border-l border-border bg-card text-card-foreground outline-none shadow-[-16px_0_40px_-20px_rgb(0_0_0/0.18)] max-md:inset-x-0 max-md:w-auto max-md:border-l-0 max-md:bg-background max-md:shadow-none @[60rem]/console:static @[60rem]/console:z-auto @[60rem]/console:shrink-0 @[60rem]/console:shadow-none"
    >
      {isMobile ? (
        <div className="sticky top-0 z-10 bg-background px-3 pt-[var(--safe-top)]">
          <div className="flex h-[52px] items-center">
            <button
              type="button"
              onClick={onClose}
              aria-label={messages.phone.back}
              className="phone-back phone-glass"
            >
              <ChevronLeft aria-hidden="true" strokeWidth={2.2} />
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={onClose}
          aria-label={messages.sections.closePanel}
          className="absolute top-5 right-4 z-10 flex size-8 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="size-4" />
        </button>
      )}
      <div className="flex flex-col gap-7 px-5 pt-1 pb-[calc(2.5rem+var(--safe-bottom,0px))] md:pt-5">
        {children}
      </div>
    </aside>
  )
  return slot ? createPortal(panel, slot) : panel
}

/** The id of what a panel is about, under its title. */
export function ConsolePanelId({ id }: { readonly id: string }) {
  return (
    <div className="flex min-w-0 items-center gap-1">
      <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={id}>
        {id}
      </span>
      <CopyButton value={id} compact />
    </div>
  )
}

/** A panel's `ConsolePanelFact`s, in two columns. */
export function ConsolePanelFacts({ children }: { readonly children: ReactNode }) {
  return (
    <dl className="grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[0.8125rem] leading-5 empty:hidden">
      {children}
    </dl>
  )
}

export function ConsolePanelFact({
  label,
  children,
}: {
  readonly label: string
  readonly children: ReactNode
}) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  )
}

/** One part of a panel, under a quiet heading. */
export function ConsolePanelSection({
  title,
  children,
}: {
  readonly title: string
  readonly children: ReactNode
}) {
  return (
    <section>
      <h3 className="mb-2 text-[0.8125rem] leading-5 text-muted-foreground">{title}</h3>
      {children}
    </section>
  )
}

/** Whether a key pressed on the page is for something else there: a field, a menu or a dialog. */
export function isKeyTaken(event: KeyboardEvent): boolean {
  const target = event.target instanceof Element ? event.target : null
  return (
    event.defaultPrevented ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    event.isComposing ||
    target?.closest("input, textarea, select, [contenteditable=true], [role=menu]") != null ||
    isDialogOpen()
  )
}

function isDialogOpen(): boolean {
  return document.querySelector("[role=dialog], [role=alertdialog]") !== null
}
