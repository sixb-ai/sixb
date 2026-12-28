import { deleteArtifact } from "@sixb/client"
import { getArtifactQueryKey, getArtifactSharingOptions } from "@sixb/client/hooks"
import type { ArtifactVersionRef } from "@sixb/core/artifacts"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  DropdownMenuItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@sixb/ui/components"
import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { LoaderCircle, Redo2, type Trash2, Undo2 } from "lucide-react"
import { type ReactNode, useState } from "react"
import { Link } from "react-router-dom"
import { useSharedGuest } from "../shared-session"
import type { ArtifactEdit } from "./artifact-edit"
import { LiveAvatars, LiveSaveStatus } from "./live/header"
import type { LiveView } from "./live/view"
import { useArtifactMessages } from "./messages"
import { type ArtifactDetail, type ArtifactVersion, useVersionQueries } from "./queries"
import { artifactLink, type ArtifactTarget } from "./target"
import { useWhen } from "./use-when"

// What an artifact's header on its page and a tab's actions in the panel's row are both made of.

export interface ViewerChrome {
  /** Show a back button that calls this, on the full page. */
  readonly onBack?: () => void
  /** Where "open full page" goes, as a route in the app; omitted on the full page itself. */
  readonly fullPageHref?: string
  /**
   * No kind or title before the header's actions: the page around it shows what the artifact is.
   * The header keeps the rest, editing's undo, redo, save state and Done among it.
   */
  readonly withoutTitle?: boolean
  /** The viewer is one of the panel's tabs, whose row stands for its header. */
  readonly tab?: ViewerTab
}

/** What a tab of the panel gives its viewer, and hears from it. */
export interface ViewerTab {
  /** The end of the panel's row, where the actions go; null while another tab is on show. */
  readonly actions: HTMLElement | null
  /** The row is narrow: Share goes into More. */
  readonly narrow: boolean
  /**
   * Hears whether the tab holds changes the reader has not saved: `ask` confirms dropping them,
   * then goes on. Null once there are none.
   */
  readonly onDraft: (ask: ((then: () => void) => void) | null) => void
  /** The artifact was deleted: the tab goes with it. */
  readonly onDeleted: () => void
  /** No link to the artifact's own page to copy: its reader cannot open it there. */
  readonly withoutPageLink?: boolean
}

/** What the page's header and a tab's actions are given: the artifact, and editing it. */
export interface ArtifactHeaderProps {
  readonly target: ArtifactTarget
  readonly detail: ArtifactDetail
  readonly version: ArtifactVersion
  /** An earlier version or a restore point is shown, not the current content. */
  readonly past: boolean
  readonly chrome: ViewerChrome
  readonly edit: ArtifactEdit
  readonly liveView: LiveView | null
  /** Starts editing, live or as a draft; undefined when there is nothing to start. */
  readonly startEdit: (() => void) | undefined
  /** Edit waits: the artifact is edited live, and its live view is still to come. */
  readonly connecting: boolean
  /** Shows a version or a restore point in place; the latest version follows the artifact. */
  readonly onVersionChange: (version: ArtifactVersionRef) => void
}

const HEADER_ACTION =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-[17px] [&_svg]:stroke-[1.75]"

/** A header action that opens a menu. */
export const HEADER_MENU_ACTION = cn(
  HEADER_ACTION,
  "data-[state=open]:bg-muted data-[state=open]:text-foreground"
)

function HeaderTooltip({
  label,
  children,
}: {
  readonly label: string
  readonly children: ReactNode
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export function HeaderButton({
  label,
  hint = label,
  onClick,
  disabled = false,
  children,
}: {
  readonly label: string
  /** What the tooltip says when the label is not enough. */
  readonly hint?: string | undefined
  readonly onClick?: (() => void) | undefined
  readonly disabled?: boolean
  readonly children: ReactNode
}) {
  return (
    <HeaderTooltip label={hint}>
      <button
        type="button"
        className={cn(HEADER_ACTION, "disabled:pointer-events-none disabled:opacity-35")}
        onClick={onClick}
        aria-label={label}
        disabled={disabled}
      >
        {children}
      </button>
    </HeaderTooltip>
  )
}

/** An action that goes somewhere: a route in the app, or a file to open or download. */
export function HeaderLink({
  label,
  to,
  href,
  download,
  target,
  className,
  children,
}: {
  readonly label: string
  readonly to?: string
  readonly href?: string
  readonly download?: string
  readonly target?: "_blank"
  readonly className?: string
  readonly children: ReactNode
}) {
  return (
    <HeaderTooltip label={label}>
      {to ? (
        <Link to={to} className={cn(HEADER_ACTION, className)} aria-label={label}>
          {children}
        </Link>
      ) : (
        <a
          href={href}
          download={download}
          target={target}
          rel={target ? "noreferrer" : undefined}
          className={HEADER_ACTION}
          aria-label={label}
        >
          {children}
        </a>
      )}
    </HeaderTooltip>
  )
}

export function UndoRedo({
  undo,
  redo,
  disabled = false,
}: {
  /** Undefined when there is nothing to take back. */
  readonly undo: (() => void) | undefined
  readonly redo: (() => void) | undefined
  readonly disabled?: boolean
}) {
  const messages = useArtifactMessages().edit
  return (
    <div className="mr-1 flex items-center">
      <HeaderButton label={messages.undo} onClick={undo} disabled={!undo || disabled}>
        <Undo2 />
      </HeaderButton>
      <HeaderButton label={messages.redo} onClick={redo} disabled={!redo || disabled}>
        <Redo2 />
      </HeaderButton>
    </div>
  )
}

/** This reader's own undo and redo on an artifact edited live. */
export function LiveUndo({ liveView: { history, undo, redo } }: { readonly liveView: LiveView }) {
  return <UndoRedo undo={history.undo ? undo : undefined} redo={history.redo ? redo : undefined} />
}

/** Who else is in an artifact held live, and where changes are while there is something to say. */
export function LivePresence({ liveView }: { readonly liveView: LiveView | null }) {
  if (!liveView) return null
  const { state, editing, live } = liveView
  return (
    <>
      {!state.left && (editing || state.connection === "offline") ? (
        <LiveSaveStatus state={state} />
      ) : null}
      <LiveAvatars live={live} />
    </>
  )
}

export function SaveDraftButton({
  edit,
  className,
}: {
  readonly edit: ArtifactEdit
  readonly className?: string
}) {
  const messages = useArtifactMessages().edit
  const saving = edit.saving.state === "saving"
  return (
    <Button
      size="sm"
      className={className}
      onClick={() => void edit.save()}
      disabled={!edit.changed || saving}
      aria-keyshortcuts="Meta+S Control+S"
    >
      {saving ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
      {saving ? messages.saving : messages.save}
    </Button>
  )
}

/** How long the header trusts whether the artifact's link is on, before reading it again. */
const LINK_STALE_MS = 60_000

/** Whether anyone with a link may view the artifact: only whoever may change it is told. */
export function useLinkOn(artifactId: string): boolean {
  const sharing = useQuery({
    ...getArtifactSharingOptions({ path: { artifactId } }),
    staleTime: LINK_STALE_MS,
    retry: false,
  })
  return (sharing.data?.links.length ?? 0) > 0
}

/** An entry of a header's menu: what it does, and a line on what that means. */
export function MenuAction({
  icon: Icon,
  title,
  detail,
  destructive = false,
  disabled = false,
  onSelect,
}: {
  readonly icon: typeof Trash2
  readonly title: string
  readonly detail: string
  readonly destructive?: boolean
  readonly disabled?: boolean
  readonly onSelect: () => void
}) {
  return (
    <DropdownMenuItem
      className="items-start gap-3 rounded-md px-2 py-1.5"
      disabled={disabled}
      onSelect={onSelect}
    >
      <Icon
        className={cn(
          "mt-0.5 size-4 shrink-0",
          destructive ? "text-destructive" : "text-muted-foreground"
        )}
        aria-hidden="true"
      />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span
          className={cn(
            "text-[13px] font-medium",
            destructive ? "text-destructive" : "text-foreground"
          )}
        >
          {title}
        </span>
        <span className="text-xs leading-snug text-muted-foreground">{detail}</span>
      </span>
    </DropdownMenuItem>
  )
}

/**
 * Asks before the owner deletes the artifact, which takes it from every conversation that shares
 * it. Deleted, its tab closes, or its page goes back.
 */
export function DeleteDialog({
  artifact,
  chrome,
  open,
  onOpenChange,
}: {
  readonly artifact: ArtifactDetail["artifact"]
  readonly chrome: ViewerChrome
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
}) {
  const messages = useArtifactMessages().viewer
  const queries = useQueryClient()
  const [state, setState] = useState<"idle" | "working" | "failed">("idle")

  const remove = async () => {
    setState("working")
    try {
      await deleteArtifact({ path: { artifactId: artifact.id }, throwOnError: true })
    } catch (error) {
      console.warn("[SixbApp] Could not delete the artifact:", error)
      setState("failed")
      return
    }

    onOpenChange(false)
    ;(chrome.tab?.onDeleted ?? chrome.onBack)?.()

    // Lists drop it; a viewer still on it reads that it is gone.
    void queries.invalidateQueries({ queryKey: [{ _id: "listArtifacts" }] })
    void queries.invalidateQueries({
      queryKey: getArtifactQueryKey({ path: { artifactId: artifact.id } }),
    })
  }

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (state === "working") return
        setState("idle")
        onOpenChange(next)
      }}
    >
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>{messages.deleteTitle(artifact.title)}</AlertDialogTitle>
          <AlertDialogDescription>{messages.deleteDescription}</AlertDialogDescription>
        </AlertDialogHeader>

        {state === "failed" ? (
          <p role="alert" className="text-sm text-destructive">
            {messages.deleteFailed}
          </p>
        ) : null}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={state === "working"}>{messages.cancel}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={state === "working"}
            onClick={(event) => {
              // It closes once the artifact is gone, not as the button is pressed.
              event.preventDefault()
              void remove()
            }}
          >
            {state === "working" ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : null}
            {state === "working" ? messages.deleting : messages.delete}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * When a version's live data was last read, in the reader's time zone: the time alone on the day,
 * the date with it after. `refresh` reads every query again.
 */
export function useLiveReading(version: ArtifactVersion) {
  const messages = useArtifactMessages().viewer
  const locale = useLocale()
  const when = useWhen()
  const { readAt, refreshing, refresh } = useVersionQueries(version)

  return {
    refreshing,
    refresh,
    label: readAt === null ? messages.live : messages.liveAt(when(readAt)),
    detail: messages.liveDetail(
      readAt === null
        ? undefined
        : new Date(readAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })
    ),
  }
}

/**
 * Whether the reader may pass the artifact on, and its page's link: the owner changes whom it is
 * shared with, the others read it. An observer and a link's guest have no link to pass on, since
 * the page opens for nobody they would send it to.
 */
export function useShareable({
  target,
  detail,
  chrome,
}: Pick<ArtifactHeaderProps, "target" | "detail" | "chrome">) {
  const guest = useSharedGuest() !== null
  const pageLink =
    chrome.tab?.withoutPageLink || guest
      ? undefined
      : () => artifactLink(target, detail.artifact.latestVersion, location.origin)
  return { shareable: !guest && (detail.access === "owner" || pageLink !== undefined), pageLink }
}
