import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { Panel, useReactFlow, useStore } from "@xyflow/react"
import { ChevronDown, Maximize, Minus, Plus } from "lucide-react"
import type { ReactNode } from "react"
import { useArtifactMessages } from "../../messages"

/** How long the board takes to move when a control moves it. */
const DURATION = 220

/**
 * The canvas's zoom, a menu in its top corner: the zoom as a percent opens it, with in, out, 100%,
 * and fit, and the keys each has. Pinching and ⌘-scrolling zoom as well.
 */
export function CanvasControls({ padding }: { readonly padding: number }) {
  const messages = useArtifactMessages().canvas
  const { zoomIn, zoomOut, zoomTo, fitView } = useReactFlow()
  const percent = Math.round(useStore((state) => state.transform[2]) * 100)
  return (
    <Panel position="top-right" className="!m-3">
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          aria-label={messages.zoomMenu(percent)}
          className="flex h-9 items-center gap-1 rounded-xl border border-border bg-background/95 pr-2 pl-3 text-xs font-medium text-muted-foreground tabular-nums shadow-[0_1px_2px_rgb(0_0_0/0.06),0_8px_24px_-12px_rgb(0_0_0/0.25)] outline-none backdrop-blur transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:text-foreground"
        >
          <span aria-live="polite">{messages.zoom(percent)}</span>
          <ChevronDown className="size-3.5 opacity-60" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={6} className="min-w-52">
          <DropdownMenuItem onSelect={() => void zoomIn({ duration: DURATION })}>
            {messages.zoomIn}
            <DropdownMenuShortcut>⌘+</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void zoomOut({ duration: DURATION })}>
            {messages.zoomOut}
            <DropdownMenuShortcut>⌘−</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => void zoomTo(1, { duration: DURATION })}>
            {messages.actualSize}
            <DropdownMenuShortcut>⌘0</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void fitView({ padding, duration: DURATION })}>
            {messages.fitView}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </Panel>
  )
}

/**
 * Zoom controls: out, the zoom as a percent, which goes to 100% when pressed, in, and fit. The
 * opened board shows them. Each stays a comfortable target on a phone.
 */
export function ZoomBar({
  zoom,
  fitLabel,
  onZoomOut,
  onActualSize,
  onZoomIn,
  onFit,
  className,
}: {
  readonly zoom: number
  /** What fitting shows: everything on the canvas, or the whole page. */
  readonly fitLabel: string
  readonly onZoomOut: () => void
  readonly onActualSize: () => void
  readonly onZoomIn: () => void
  readonly onFit: () => void
  readonly className?: string
}) {
  const messages = useArtifactMessages().canvas
  return (
    <div
      className={cn(
        "flex items-center gap-0.5 rounded-xl border border-border bg-background/90 p-1 shadow-[0_1px_2px_rgb(0_0_0/0.06),0_8px_24px_-12px_rgb(0_0_0/0.25)] backdrop-blur",
        className
      )}
    >
      <Control label={messages.zoomOut} onClick={onZoomOut}>
        <Minus className="size-4" aria-hidden="true" />
      </Control>
      <button
        type="button"
        title={messages.actualSize}
        onClick={onActualSize}
        className="h-8 w-12 rounded-lg text-center text-xs font-medium text-muted-foreground tabular-nums outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span aria-live="polite">{messages.zoom(Math.round(zoom * 100))}</span>
        <span className="sr-only">, {messages.actualSize}</span>
      </button>
      <Control label={messages.zoomIn} onClick={onZoomIn}>
        <Plus className="size-4" aria-hidden="true" />
      </Control>
      <span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />
      <Control label={fitLabel} onClick={onFit} wide>
        <Maximize className="size-3.5" aria-hidden="true" />
        <span className="text-xs font-medium">{messages.fit}</span>
      </Control>
    </div>
  )
}

function Control({
  label,
  onClick,
  wide = false,
  children,
}: {
  readonly label: string
  readonly onClick: () => void
  readonly wide?: boolean
  readonly children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={
        wide
          ? "flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          : "flex size-8 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      }
    >
      {children}
    </button>
  )
}
