import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import {
  ArrowDownToLine,
  ArrowUpRight,
  Box,
  ChevronLeft,
  ChevronRight,
  Globe,
  History,
  LoaderCircle,
  type LucideIcon,
  Maximize2,
  MoreHorizontal,
  PencilLine,
  Radio,
  RotateCcw,
  Share,
  Trash2,
} from "lucide-react"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { Link } from "react-router-dom"
import { objectHref } from "../pages/routes"
import type { ArtifactEdit } from "./artifact-edit"
import { DownloadEntries, type DownloadOption, useDownload, useEntryDownloads } from "./downloads"
import { useFileName } from "./file-source"
import {
  type ArtifactHeaderProps,
  DeleteDialog,
  HEADER_MENU_ACTION,
  HeaderButton,
  HeaderLink,
  LivePresence,
  LiveUndo,
  SaveDraftButton,
  UndoRedo,
  useLinkOn,
  useLiveReading,
  useShareable,
  type ViewerChrome,
  type ViewerTab,
} from "./header-parts"
import { HeaderStatus } from "./header-status"
import { useArtifactHolders } from "./holders"
import { LiveAvatars, LiveSaveStatus } from "./live/header"
import type { LiveView } from "./live/view"
import { useArtifactMessages } from "./messages"
import { usePageReset } from "./page-state"
import { type ArtifactDetail, type ArtifactVersion, holdsQueries } from "./queries"
import { useWorkbookDownloads } from "./renderers/sheet/downloads"
import { VideoExportEntries, VideoExportMark } from "./renderers/video/export"
import { useVideoExport } from "./renderers/video/export-state"
import { ShareDialog } from "./share-dialog"
import type { FileTarget } from "./target"
import { RestoreDialog, useVersionActions, VersionEntries, VersionStatus } from "./version-menu"

// A tab's end of the panel's row. The tabs say what is open, so the row keeps only what a reader
// does all the time: Edit where it edits, Share, and More for the rest. Editing puts its own
// actions in the same place, until it is done.

type ArtifactTabActionsProps = ArtifactHeaderProps & { readonly tab: ViewerTab }

/** What the reader does with the artifact on show, at the end of the panel's row. */
export function ArtifactTabActions(props: ArtifactTabActionsProps) {
  const { tab, edit, liveView, detail } = props
  if (!tab.actions) return null

  // A canvas is edited where it is read: it keeps every action, its undo and redo before them.
  const editsLive = !!liveView?.editing && detail.artifact.kind !== "canvas"
  return createPortal(
    editsLive ? (
      <LiveEditActions liveView={liveView} />
    ) : edit.editing ? (
      <DraftActions edit={edit} narrow={tab.narrow} />
    ) : (
      <ReadingActions {...props} />
    ),
    tab.actions
  )
}

/** While a live document or video is edited: who is here, where the changes are, and Done. */
function LiveEditActions({ liveView }: { readonly liveView: LiveView }) {
  const messages = useArtifactMessages().live
  return (
    <>
      <LiveSaveStatus state={liveView.state} />
      <LiveAvatars live={liveView.live} />
      <LiveUndo liveView={liveView} />
      <Button size="sm" onClick={liveView.stop}>
        {messages.done}
      </Button>
    </>
  )
}

/** While a sheet or a canvas is edited as a draft: undo, redo, Discard and Save. */
function DraftActions({ edit, narrow }: { readonly edit: ArtifactEdit; readonly narrow: boolean }) {
  const messages = useArtifactMessages().edit
  const saving = edit.saving.state === "saving"
  return (
    <>
      <UndoRedo undo={edit.undo} redo={edit.redo} disabled={saving} />
      {narrow ? (
        <HeaderButton label={messages.discard} onClick={edit.discard} disabled={saving}>
          <Trash2 />
        </HeaderButton>
      ) : (
        <Button size="sm" variant="ghost" onClick={edit.discard} disabled={saving}>
          {messages.discard}
        </Button>
      )}
      <SaveDraftButton edit={edit} className="ml-1" />
    </>
  )
}

function ReadingActions({ tab, onVersionChange, ...artifactProps }: ArtifactTabActionsProps) {
  const { detail, version, chrome, liveView, startEdit, connecting } = artifactProps
  const messages = useArtifactMessages()
  const { artifact } = detail
  const [sharing, setSharing] = useState(false)
  const { shareable, pageLink } = useShareable(artifactProps)

  return (
    <>
      <LivePresence liveView={liveView} />
      {liveView?.editing ? <LiveUndo liveView={liveView} /> : null}
      {connecting ? (
        <HeaderButton label={messages.live.connecting} disabled>
          <LoaderCircle className="animate-spin motion-reduce:animate-none" />
        </HeaderButton>
      ) : startEdit ? (
        <HeaderButton label={messages.edit.edit} onClick={startEdit}>
          <PencilLine />
        </HeaderButton>
      ) : null}
      {shareable && !tab.narrow ? (
        <ShareIcon artifactId={artifact.id} onClick={() => setSharing(true)} />
      ) : null}
      <More
        // A menu open on one version's files and restore points starts again on another's.
        key={version.version}
        detail={detail}
        version={version}
        chrome={chrome}
        onVersionChange={onVersionChange}
        onShare={shareable && tab.narrow ? () => setSharing(true) : undefined}
      />
      {shareable ? (
        <ShareDialog
          artifactId={artifact.id}
          title={version.title}
          manage={detail.access === "owner"}
          pageLink={pageLink}
          open={sharing}
          onOpenChange={setSharing}
        />
      ) : null}
    </>
  )
}

/** Share: a globe while anyone with the link may view the artifact. */
function ShareIcon({
  artifactId,
  onClick,
}: {
  readonly artifactId: string
  readonly onClick: () => void
}) {
  const messages = useArtifactMessages().share
  const linkOn = useLinkOn(artifactId)
  return (
    <HeaderButton
      label={messages.share}
      hint={linkOn ? messages.linkNotice : undefined}
      onClick={onClick}
    >
      {linkOn ? <Globe /> : <Share />}
    </HeaderButton>
  )
}

/** Where More is: its first page, or the versions or files one of its entries opens in its place. */
type Page = "all" | "versions" | "download"

/**
 * The row's More: everything else a reader does with an artifact. The versions and the files open
 * in the menu itself, never beside it, where a phone has no room.
 */
function More(props: {
  readonly detail: ArtifactDetail
  readonly version: ArtifactVersion
  readonly chrome: ViewerChrome
  readonly onVersionChange: (version: number) => void
  readonly onShare: (() => void) | undefined
}) {
  const { kind } = props.detail.artifact
  if (kind === "sheet") return <SheetMore {...props} />
  if (kind === "video" && props.version.exportable) return <VideoMore {...props} />
  return <EntryMore {...props} />
}

type MoreProps = Parameters<typeof More>[0]

function SheetMore(props: MoreProps) {
  return (
    <MoreMenu {...props} downloads={useWorkbookDownloads(props.version, props.version.title)} />
  )
}

function EntryMore(props: MoreProps) {
  return (
    <MoreMenu {...props} downloads={useEntryDownloads(props.version, props.detail.artifact.kind)} />
  )
}

function VideoMore(props: MoreProps) {
  const exported = useVideoExport(props.version)
  const { view } = exported
  return (
    <MoreMenu
      {...props}
      downloads={[]}
      exported={
        view.state === "loading" ? undefined : (
          <VideoExportEntries version={props.version} exported={exported} keepOpen />
        )
      }
      mark={view.state === "rendering" ? <VideoExportMark view={view} /> : undefined}
    />
  )
}

function MoreMenu({
  detail,
  version,
  chrome,
  onVersionChange,
  onShare,
  downloads,
  exported,
  mark,
}: MoreProps & {
  readonly downloads: readonly DownloadOption[]
  /** A video's MP4, which has entries of its own while it renders. */
  readonly exported?: ReactNode
  /** What the button shows while something in the menu is at work. */
  readonly mark?: ReactNode
}) {
  const messages = useArtifactMessages()
  const { artifact, access } = detail
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState<Page>("all")
  const [deleting, setDeleting] = useState(false)
  const versions = useVersionActions(detail, open && page === "versions")
  const download = useDownload()
  const reset = usePageReset(detail)

  const latest = version.version === artifact.latestVersion
  const [only] = downloads.length === 1 ? downloads : []
  const working = download.state === "working" || reset.state === "working"
  const deletable = access === "owner"
  // A link to this artifact shows its guest the latest version alone: there is no other.
  const versioned = !detail.latestOnly

  const pages = (to: Page) => (event: Event) => {
    event.preventDefault()
    setPage(to)
  }

  return (
    <>
      <DropdownMenu
        modal={false}
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          if (next) setPage("all")
        }}
      >
        <DropdownMenuTrigger
          aria-label={messages.viewer.more}
          title={messages.viewer.more}
          className={HEADER_MENU_ACTION}
        >
          {working ? (
            <LoaderCircle className="animate-spin" aria-hidden="true" />
          ) : (
            (mark ?? <MoreHorizontal aria-hidden="true" />)
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={6}
          className="max-h-[min(30rem,var(--radix-dropdown-menu-content-available-height))] w-[min(17rem,calc(100vw-1.5rem))] p-1.5"
        >
          {page === "versions" ? (
            <>
              <BackEntry label={messages.viewer.versions} onSelect={pages("all")} />
              <VersionEntries
                detail={detail}
                version={version}
                actions={versions}
                onVersionChange={onVersionChange}
              />
            </>
          ) : page === "download" ? (
            <>
              <BackEntry label={messages.viewer.downloadLabel} onSelect={pages("all")} />
              {exported ?? (
                <DownloadEntries
                  options={downloads}
                  busy={download.state === "working"}
                  onChoose={download.choose}
                />
              )}
            </>
          ) : (
            <>
              {onShare ? (
                <Entry icon={Share} label={messages.share.share} onSelect={onShare} />
              ) : null}
              {chrome.fullPageHref ? (
                <Entry
                  icon={Maximize2}
                  label={messages.viewer.openFullPage}
                  to={chrome.fullPageHref}
                />
              ) : null}
              {only ? (
                <Entry
                  icon={ArrowDownToLine}
                  label={messages.viewer.downloadLabel}
                  detail={only.type.toUpperCase()}
                  {...(only.href
                    ? { href: only.href, download: only.fileName }
                    : { onSelect: () => void download.choose(only) })}
                />
              ) : downloads.length > 0 || exported ? (
                <Entry
                  icon={ArrowDownToLine}
                  label={messages.viewer.downloadLabel}
                  opens
                  onSelect={pages("download")}
                />
              ) : null}
              {versioned ? (
                <Entry
                  icon={History}
                  label={messages.viewer.versions}
                  detail={
                    version.frozen
                      ? messages.viewer.versionLabel(version.version)
                      : messages.versions.current
                  }
                  opens
                  onSelect={pages("versions")}
                />
              ) : null}
              {holdsQueries(version) ? <LiveEntry version={version} /> : null}
              <HolderEntries artifactId={artifact.id} />
              {reset.available || deletable ? (
                <DropdownMenuSeparator className="my-1.5 first:hidden" />
              ) : null}
              {reset.available ? (
                <Entry
                  icon={RotateCcw}
                  label={messages.page.reset}
                  disabled={reset.state === "working"}
                  onSelect={() => void reset.run()}
                />
              ) : null}
              {deletable ? (
                <Entry
                  icon={Trash2}
                  label={messages.viewer.delete}
                  destructive
                  onSelect={() => setDeleting(true)}
                />
              ) : null}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <VersionStatus actions={versions} />
      {download.state === "failed" ? (
        <HeaderStatus failed>{messages.viewer.downloadFailed}</HeaderStatus>
      ) : null}
      {reset.state === "failed" ? (
        <HeaderStatus failed>{messages.page.resetFailed}</HeaderStatus>
      ) : null}

      <RestoreDialog
        detail={detail}
        current={latest ? version : null}
        point={versions.restoring}
        onClose={() => versions.setRestoring(null)}
        onRestored={() => onVersionChange(artifact.latestVersion)}
      />
      {deletable ? (
        <DeleteDialog
          artifact={artifact}
          chrome={chrome}
          open={deleting}
          onOpenChange={setDeleting}
        />
      ) : null}
    </>
  )
}

const ENTRY = "h-8 gap-2.5 rounded-md px-2 text-[13px] [&_svg]:size-4"

/** An entry's icon, its label, and a quieter word at its end. */
function EntryContent({
  icon: Icon,
  iconClassName = "text-muted-foreground",
  label,
  detail,
  opens = false,
}: {
  readonly icon: LucideIcon
  readonly iconClassName?: string | undefined
  readonly label: string
  readonly detail?: string | undefined
  /** It opens a page in the menu's place. */
  readonly opens?: boolean
}) {
  return (
    <>
      <Icon className={iconClassName} aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {detail ? (
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{detail}</span>
      ) : null}
      {opens ? (
        <ChevronRight className="-mr-0.5 size-3.5! text-muted-foreground/70" aria-hidden="true" />
      ) : null}
    </>
  )
}

/** One entry of More: an action, a page or a file to go to, or what opens in the menu's place. */
function Entry({
  icon,
  label,
  detail,
  opens = false,
  destructive = false,
  disabled = false,
  to,
  href,
  download,
  onSelect,
}: {
  readonly icon: LucideIcon
  readonly label: string
  readonly detail?: string
  readonly opens?: boolean
  readonly destructive?: boolean
  readonly disabled?: boolean
  readonly to?: string
  readonly href?: string
  readonly download?: string | undefined
  readonly onSelect?: (event: Event) => void
}) {
  const content = (
    <EntryContent
      icon={icon}
      label={label}
      detail={detail}
      opens={opens}
      {...(destructive ? { iconClassName: "" } : {})}
    />
  )
  return (
    <DropdownMenuItem
      asChild={Boolean(to || href)}
      disabled={disabled}
      variant={destructive ? "destructive" : "default"}
      className={ENTRY}
      {...(onSelect ? { onSelect } : {})}
    >
      {to ? (
        <Link to={to}>{content}</Link>
      ) : href ? (
        <a href={href} download={download}>
          {content}
        </a>
      ) : (
        content
      )}
    </DropdownMenuItem>
  )
}

/** The way back to More from a page of it, which has the focus as the page opens. */
function BackEntry({
  label,
  onSelect,
}: {
  readonly label: string
  readonly onSelect: (event: Event) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => ref.current?.focus(), [])
  return (
    <>
      <DropdownMenuItem ref={ref} className={cn(ENTRY, "font-medium")} onSelect={onSelect}>
        <ChevronLeft className="text-muted-foreground" aria-hidden="true" />
        {label}
      </DropdownMenuItem>
      <DropdownMenuSeparator className="my-1.5" />
    </>
  )
}

/** When live data was last read; chosen, it reads it again, the menu left open to see it. */
function LiveEntry({ version }: { readonly version: ArtifactVersion }) {
  const messages = useArtifactMessages().viewer
  const { label, detail, refreshing, refresh } = useLiveReading(version)
  return (
    <DropdownMenuItem
      title={detail}
      aria-busy={refreshing || undefined}
      className={ENTRY}
      onSelect={(event) => {
        event.preventDefault()
        refresh()
      }}
    >
      <EntryContent
        icon={Radio}
        iconClassName={cn("text-success", refreshing && "animate-pulse motion-reduce:animate-none")}
        label={messages.refresh}
        detail={label}
      />
    </DropdownMenuItem>
  )
}

/** The objects that hold the artifact, each opening its page. */
function HolderEntries({ artifactId }: { readonly artifactId: string }) {
  const messages = useArtifactMessages().viewer
  const { holders, label, opens } = useArtifactHolders(artifactId)
  if (holders.length === 0) return null

  return (
    <>
      <DropdownMenuSeparator className="my-1.5 first:hidden" />
      {holders.map((holder) => {
        const name = `${messages.belongsTo} ${label(holder)}`
        const content = (
          <EntryContent
            icon={Box}
            iconClassName="text-emerald-600 dark:text-emerald-400"
            label={label(holder)}
          />
        )
        return (
          <DropdownMenuItem
            key={`${holder.objectTypeId}:${holder.primaryId}:${holder.propertyId}`}
            asChild
            disabled={!opens}
            className={cn(ENTRY, "data-[disabled]:opacity-100")}
          >
            {opens ? (
              <Link to={objectHref(holder.objectTypeId, holder.primaryId)} aria-label={name}>
                {content}
              </Link>
            ) : (
              <span aria-label={name}>{content}</span>
            )}
          </DropdownMenuItem>
        )
      })}
    </>
  )
}

/** A file's actions: open it in a browser tab, or download it. */
export function FileTabActions({
  tab,
  target,
}: {
  readonly tab: ViewerTab
  readonly target: FileTarget
}) {
  const messages = useArtifactMessages().viewer
  const { source } = target
  const name = useFileName(source)
  if (!tab.actions) return null

  return createPortal(
    <>
      <HeaderLink href={source.inlineUrl} target="_blank" label={messages.openInNewTab(name)}>
        <ArrowUpRight />
      </HeaderLink>
      <HeaderLink href={source.downloadUrl} download={name} label={messages.download(name)}>
        <ArrowDownToLine />
      </HeaderLink>
    </>,
    tab.actions
  )
}

/** Under the row while an earlier version is on show: which, and the way back to the latest. */
export function EarlierVersionNotice({
  version,
  onReturn,
}: {
  readonly version: number
  readonly onReturn: () => void
}) {
  const messages = useArtifactMessages().viewer
  return (
    <div
      role="status"
      className="flex h-[38px] shrink-0 items-center gap-2 border-b border-border/60 bg-muted/40 pr-2 pl-4 text-[13px]"
    >
      <span className="min-w-0 flex-1 truncate font-medium text-foreground tabular-nums">
        {messages.versionLabel(version)}
      </span>
      <Button
        size="sm"
        variant="ghost"
        className="h-7 text-[13px] text-muted-foreground hover:text-foreground"
        onClick={onReturn}
      >
        {messages.backToCurrent}
      </Button>
    </div>
  )
}
