import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { memo, type ReactNode, useCallback, useEffect, useRef } from "react"
import { readArtifactPanelWidth, writeArtifactPanelWidth } from "./artifact-panel-state"

interface PanelHandle {
  collapse(): void
  expand(): void
  getSize(): { readonly asPercentage: number; readonly inPixels: number }
  isCollapsed(): boolean
  resize(size: number | string): void
}

// Keep the conversation wrapper stable while the panel opens, closes, or changes target.
const ConversationPane = memo(function ConversationPane({ children }: { children: ReactNode }) {
  return <div className="h-full min-h-0 min-w-0">{children}</div>
})

/** The conversation, with its artifact panel beside it at the width its reader last chose. */
export function ArtifactWorkspace({
  idPrefix,
  revealKey,
  viewer,
  children,
}: {
  readonly idPrefix: string
  /** Changes whenever the panel should show itself: a new target, or the same one asked again. */
  readonly revealKey: string | null
  readonly viewer: ReactNode
  readonly children: ReactNode
}) {
  const open = revealKey !== null
  const panelRef = useRef<PanelHandle | null>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const sizedRef = useRef(false)

  // biome-ignore lint/correctness/useExhaustiveDependencies: each new reveal key reruns this.
  useEffect(() => {
    const panel = panelRef.current
    const content = contentRef.current
    if (!panel || !content) return
    if (!open) {
      // Its tabs stay drawn at the width they had, so what the reader left is where they left it.
      if (content.offsetWidth > 0) content.style.width = `${content.offsetWidth}px`
      panel.collapse()
      sizedRef.current = false
      return
    }
    content.style.width = ""
    if (!sizedRef.current) {
      sizedRef.current = true
      panel.resize(readArtifactPanelWidth() ?? "50%")
      return
    }
    // Asking for a target again brings back a panel the reader collapsed by dragging the handle.
    if (panel.isCollapsed()) panel.expand()
  }, [open, revealKey])

  const rememberWidth = useCallback(() => {
    const size = panelRef.current?.getSize()
    if (open && size && size.inPixels > 0) writeArtifactPanelWidth(size.inPixels)
  }, [open])

  return (
    <ResizablePanelGroup
      id={`${idPrefix}-workspace`}
      orientation="horizontal"
      onLayoutChanged={rememberWidth}
      className="min-h-0"
    >
      <ResizablePanel id={`${idPrefix}-conversation`} defaultSize="100%" minSize="30%">
        <ConversationPane>{children}</ConversationPane>
      </ResizablePanel>
      <ResizableHandle
        className={cn(
          // Over both its neighbours, which would each cover an edge of the line as it widens, and
          // opaque, so it looks the same beside a dark page as beside a light one.
          "z-20 bg-transparent transition-opacity focus-visible:ring-0 focus-visible:ring-offset-0",
          "before:pointer-events-none before:absolute before:inset-y-0 before:left-1/2 before:w-px before:-translate-x-1/2 before:bg-(--line) before:transition-[width,background-color] before:duration-150",
          // Mixed here and not on the line: Bun's dev server drops a mixed colour of a `::before`.
          "[--line:color-mix(in_oklab,var(--border)_70%,var(--background))]",
          "hover:[--line:color-mix(in_oklab,var(--foreground)_25%,var(--background))] hover:before:w-0.5",
          "focus-visible:[--line:var(--ring)] focus-visible:before:w-0.5",
          "data-[separator=active]:[--line:color-mix(in_oklab,var(--foreground)_35%,var(--background))] data-[separator=active]:before:w-[3px]",
          !open && "pointer-events-none invisible opacity-0"
        )}
      />
      <ResizablePanel
        id={`${idPrefix}-artifact`}
        defaultSize="0%"
        minSize="20rem"
        maxSize="70%"
        groupResizeBehavior="preserve-pixel-size"
        collapsedSize="0%"
        collapsible
        panelRef={(panel) => {
          panelRef.current = panel
        }}
      >
        <div
          ref={contentRef}
          aria-hidden={!open}
          inert={!open}
          className={cn("flex h-full min-h-0 min-w-0 flex-col bg-background", !open && "invisible")}
        >
          {viewer}
        </div>
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}
