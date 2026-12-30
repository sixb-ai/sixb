import { cn } from "@sixb/ui/lib/utils"
import { ViewportPortal } from "@xyflow/react"
import { Check, Link2 } from "lucide-react"
import { useCopyFeedback } from "../../copy-feedback"
import { useArtifactMessages } from "../../messages"
import { TOOL } from "./dock"
import { place, useBoxes } from "./presence"

/**
 * Copies the link to a board or a section, and says so for a moment. By an item's name it shows
 * while the item is hovered (`group/named`), and always under a finger; as a tool, it always shows.
 */
export function CopyLinkButton({
  title,
  link,
  tool = false,
}: {
  /** The board's or the section's name. */
  readonly title: string
  readonly link: () => string
  /** In an opened board's header, rather than by an item's name. */
  readonly tool?: boolean
}) {
  const messages = useArtifactMessages().canvas
  const { copied, copy } = useCopyFeedback()
  const label = copied ? messages.linkCopied : messages.copyLink(title)
  const Icon = copied ? Check : Link2

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => void copy(link())}
      // Typing into a section's heading starts with a double-click on it, not on its button.
      onDoubleClick={(event) => event.stopPropagation()}
      className={
        tool
          ? TOOL
          : cn(
              // React Flow leaves a press on it to the button: no pan, no drag.
              "nodrag nopan pointer-events-auto -my-1 flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 outline-none transition hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/named:opacity-100 [@media(hover:none)]:opacity-100",
              copied && "opacity-100"
            )
      }
    >
      <Icon className={tool ? undefined : "size-3.5"} aria-hidden="true" />
    </button>
  )
}

/** Outlines the item a link opened the canvas on, for a moment: which of those in view it is. */
export function Arrival({ id, onEnd }: { readonly id: string; readonly onEnd: () => void }) {
  const box = useBoxes([id]).get(id)
  if (!box) return null

  return (
    <ViewportPortal>
      <div
        data-arrival={id}
        className="sixb-canvas-arrival pointer-events-none absolute rounded-[8px]"
        style={place(box, 4)}
        onAnimationEnd={onEnd}
      />
    </ViewportPortal>
  )
}
