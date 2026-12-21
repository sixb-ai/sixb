import { cn } from "@sixb/ui/lib/utils"
import { ChevronRight } from "lucide-react"
import type { ReactNode } from "react"
import { ArtifactLabel } from "../../artifacts/card-preview"

/**
 * What one message holds, as a single card with a row for each: the artifacts a reply published,
 * or the files attached to a message.
 */
export function ThumbnailRows({
  label,
  className,
  children,
}: {
  readonly label?: string
  readonly className?: string
  /** One {@link ThumbnailRow} each. */
  readonly children: ReactNode
}) {
  return (
    <ul
      aria-label={label}
      className={cn(
        "w-full max-w-[30rem] overflow-hidden rounded-[14px] border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.04)]",
        className
      )}
    >
      {children}
    </ul>
  )
}

/** What a row does when it is chosen. */
type RowAction =
  /** Shows it beside the conversation, where it may be `selected` already. */
  | { readonly onOpen: () => void; readonly selected: boolean }
  /** Goes to its page, in a new tab when that leaves the app. */
  | { readonly href: string; readonly newTab?: boolean }

/** A thumbnail, a title, and a line about it, which open what they show; still without an action. */
export function ThumbnailRow({
  thumbnail,
  title,
  detail,
  label,
  action,
}: {
  readonly thumbnail: ReactNode
  readonly title: string
  readonly detail: string
  /** Names the row's control. */
  readonly label: string
  readonly action?: RowAction
}) {
  const selected = action !== undefined && "onOpen" in action && action.selected
  const className = cn(
    "group flex min-h-16 w-full items-center gap-[13px] py-2 pr-3.5 pl-2 text-left outline-none transition-colors duration-150 focus-visible:rounded-[13px] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
    selected ? "bg-foreground/[0.055]" : action && "hover:bg-foreground/[0.025]"
  )
  const content = (
    <>
      <ArtifactLabel
        title={title}
        detail={detail}
        icon={thumbnail}
        large
        className="flex-1 gap-[13px]"
      />
      {action ? (
        <ChevronRight
          className="size-4 shrink-0 -translate-x-[3px] text-muted-foreground opacity-0 transition-[opacity,translate] duration-200 group-hover:translate-x-0 group-hover:opacity-100 motion-reduce:transition-none"
          aria-hidden="true"
        />
      ) : null}
    </>
  )
  return (
    // The hairline between rows starts under their titles, past the thumbnails.
    <li className="relative min-w-0 not-first:before:absolute not-first:before:top-0 not-first:before:right-0 not-first:before:left-[77px] not-first:before:h-px not-first:before:bg-border not-first:before:opacity-75">
      {action === undefined ? (
        <div className={className}>{content}</div>
      ) : "onOpen" in action ? (
        <button
          type="button"
          className={className}
          onClick={action.onOpen}
          aria-label={label}
          aria-pressed={action.selected}
        >
          {content}
        </button>
      ) : (
        <a
          href={action.href}
          className={className}
          aria-label={label}
          {...(action.newTab ? { target: "_blank", rel: "noreferrer" } : {})}
        >
          {content}
        </a>
      )}
    </li>
  )
}
