import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  TooltipProvider,
} from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import {
  ArrowLeft,
  Globe,
  LoaderCircle,
  Maximize2,
  MoreHorizontal,
  PencilLine,
  RotateCcw,
  Trash2,
} from "lucide-react"
import { type ReactNode, useState } from "react"
import { DownloadMenu, useEntryDownloads } from "./downloads"
import {
  type ArtifactHeaderProps,
  DeleteDialog,
  HEADER_MENU_ACTION,
  HeaderButton,
  HeaderLink,
  LivePresence,
  LiveUndo,
  MenuAction,
  SaveDraftButton,
  UndoRedo,
  useLinkOn,
  useLiveReading,
  useShareable,
  type ViewerChrome,
} from "./header-parts"
import { ArtifactHolders } from "./holders"
import { type ArtifactKindName, ArtifactKindTile } from "./kind-icon"
import { LiveAvatars, LiveSaveStatus } from "./live/header"
import type { LiveView } from "./live/view"
import { useArtifactMessages } from "./messages"
import { usePageReset } from "./page-state"
import { type ArtifactDetail, type ArtifactVersion, holdsQueries } from "./queries"
import { useWorkbookDownloads } from "./renderers/sheet/downloads"
import { VideoExportEntries, VideoExportMark, VideoExportMenu } from "./renderers/video/export"
import { useVideoExport } from "./renderers/video/export-state"
import { ShareDialog } from "./share-dialog"
import { HistoryMenu } from "./version-history"

/**
 * An artifact's header on a page of its own, on one line: what it is, its version and whom it
 * belongs to, then what the reader does with it. Editing puts its own actions in the same place.
 */
export function ArtifactPageHeader({
  target,
  detail,
  version,
  past,
  chrome: givenChrome,
  edit,
  liveView,
  startEdit,
  connecting,
  onVersionChange,
}: ArtifactHeaderProps) {
  const messages = useArtifactMessages()
  const { artifact } = detail
  const { onBack } = givenChrome
  // Back asks first about a draft with changes.
  const chrome = onBack ? { ...givenChrome, onBack: () => edit.leave(onBack) } : givenChrome
  // A canvas is edited where it is read, its undo and redo in the header beside the rest.
  const editsCanvas = artifact.kind === "canvas" && !!liveView?.editing
  // A phone's header folds a video's Edit into More, with its MP4, so the title keeps its room.
  const videoEdit = artifact.kind === "video" ? startEdit : undefined
  const { shareable, pageLink } = useShareable({ target, detail, chrome })
  if (liveView?.editing && !editsCanvas) {
    return <LiveEditBar chrome={chrome} detail={detail} version={version} liveView={liveView} />
  }
  if (edit.editing) {
    // The draft bar: what is being edited, Discard, and Save. As the header narrows to a phone's,
    // the state and Discard fold to icons, and the kind and full page give way, so Save stays in
    // view.
    const saving = edit.saving.state === "saving"
    const state = edit.changed ? messages.edit.unsaved : messages.edit.editing
    return (
      <PageHeaderBar
        chrome={chrome}
        editing
        leading={
          <span className="hidden @md:contents">
            <ArtifactKindTile kind={artifact.kind} label={messages.kinds[artifact.kind]} />
          </span>
        }
        title={version.title}
        accessory={
          <span
            title={state}
            className="hidden h-5 shrink-0 items-center gap-1.5 rounded-full bg-[color-mix(in_oklab,var(--primary)_10%,transparent)] px-[7px] py-0.5 text-xs font-medium whitespace-nowrap text-primary @xs:flex @3xl:px-2.5"
          >
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 rounded-full bg-primary",
                edit.changed &&
                  "shadow-[0_0_0_3px_color-mix(in_oklab,var(--primary)_22%,transparent)]"
              )}
            />
            <span className="sr-only @3xl:not-sr-only">{state}</span>
          </span>
        }
      >
        <div className="flex items-center gap-1.5 pr-1">
          <UndoRedo undo={edit.undo} redo={edit.redo} disabled={saving} />
          <Button
            size="sm"
            variant="ghost"
            onClick={edit.discard}
            disabled={saving}
            aria-label={messages.edit.discard}
            title={messages.edit.discard}
            className="size-8 px-0 @lg:w-auto @lg:px-3"
          >
            {/* Wrapped, so the button keeps its padding when the label shows. */}
            <span className="contents @lg:hidden">
              <Trash2 aria-hidden="true" />
            </span>
            <span className="hidden @lg:inline">{messages.edit.discard}</span>
          </Button>
          <SaveDraftButton edit={edit} />
        </div>
      </PageHeaderBar>
    )
  }
  // As the header narrows to a phone's, the kind, Edit's label and the Live dot, which Refresh
  // stands for beside it, give way, then the object that holds it, so nothing covers an action.
  return (
    <PageHeaderBar
      chrome={chrome}
      leading={
        <span className="hidden @md:contents">
          <ArtifactKindTile kind={artifact.kind} label={messages.kinds[artifact.kind]} />
        </span>
      }
      title={version.title}
      accessory={
        <>
          {/* A link to this artifact shows its guest the latest version alone: there is no other. */}
          {detail.latestOnly ? null : (
            <HistoryMenu
              detail={detail}
              version={version}
              past={past}
              onVersionChange={onVersionChange}
            />
          )}
          <span className="hidden @sm:contents">
            <ArtifactHolders artifactId={artifact.id} />
          </span>
          {holdsQueries(version) ? <LiveStatus version={version} /> : null}
          <LivePresence liveView={liveView} />
        </>
      }
    >
      {liveView && editsCanvas ? <LiveUndo liveView={liveView} /> : null}
      {connecting ? (
        <Button size="sm" variant="ghost" className="mr-0.5 text-muted-foreground" disabled>
          <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
          {messages.live.connecting}
        </Button>
      ) : startEdit ? (
        <span className={videoEdit ? "hidden @md:contents" : "contents"}>
          <EditButton onClick={startEdit} />
        </span>
      ) : null}
      {artifact.kind === "sheet" ? (
        <SheetDownloadMenu version={version} />
      ) : artifact.kind === "video" ? null : (
        <EntryDownloadMenu version={version} kind={artifact.kind} />
      )}
      {artifact.kind === "video" && version.exportable ? (
        <VideoExportActions
          detail={detail}
          chrome={chrome}
          version={version}
          past={past}
          onEdit={videoEdit}
        />
      ) : (
        <ArtifactMenu
          detail={detail}
          chrome={chrome}
          past={past}
          folded={videoEdit ? <VideoEditEntry onEdit={videoEdit} /> : null}
        />
      )}
      {shareable ? (
        <ShareButton
          artifactId={artifact.id}
          title={version.title}
          manage={detail.access === "owner"}
          pageLink={pageLink}
        />
      ) : null}
    </PageHeaderBar>
  )
}

/**
 * The header while the reader edits a live designed document or video: who else is here and where
 * their changes are, this reader's own undo and redo, and Done. Nothing waits to be saved: each
 * change is everyone's as it is made. As the header narrows, the kind and the save state's words
 * give way.
 */
function LiveEditBar({
  chrome,
  detail,
  version,
  liveView,
}: {
  readonly chrome: ViewerChrome
  readonly detail: ArtifactDetail
  readonly version: ArtifactVersion
  readonly liveView: LiveView
}) {
  const messages = useArtifactMessages()
  const { artifact } = detail
  return (
    <PageHeaderBar
      chrome={chrome}
      editing
      leading={
        <span className="hidden @md:contents">
          <ArtifactKindTile kind={artifact.kind} label={messages.kinds[artifact.kind]} />
        </span>
      }
      title={version.title}
      accessory={
        <>
          <LiveSaveStatus state={liveView.state} />
          <LiveAvatars live={liveView.live} />
        </>
      }
    >
      <div className="flex items-center gap-1.5 pr-1">
        <LiveUndo liveView={liveView} />
        <Button size="sm" onClick={liveView.stop}>
          {messages.live.done}
        </Button>
      </div>
    </PageHeaderBar>
  )
}

/**
 * Says a version's data is live, and when the reader last read it, in their time zone: the time
 * alone on the day, the date with it after. Pressed, it reads every query again, its dot pulsing
 * meanwhile. A narrow header keeps its dot, the words in its title.
 */
function LiveStatus({ version }: { readonly version: ArtifactVersion }) {
  const messages = useArtifactMessages().viewer
  const { label, detail, refreshing, refresh } = useLiveReading(version)

  return (
    <button
      type="button"
      title={detail}
      aria-label={messages.refresh}
      aria-busy={refreshing || undefined}
      data-live=""
      onClick={refresh}
      className="flex h-5 shrink-0 items-center gap-1.5 rounded-full bg-[color-mix(in_oklab,var(--success)_10%,transparent)] px-[7px] py-0.5 text-xs font-medium whitespace-nowrap text-success tabular-nums outline-none transition-colors hover:bg-[color-mix(in_oklab,var(--success)_18%,transparent)] focus-visible:ring-2 focus-visible:ring-ring @lg:px-2"
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 rounded-full bg-success",
          refreshing && "animate-pulse motion-reduce:animate-none"
        )}
      />
      <span aria-hidden="true" className="hidden @lg:inline">
        {label}
      </span>
    </button>
  )
}

/** Edit, which a phone's header folds to its icon, so the header's actions keep their room. */
function EditButton({ onClick }: { readonly onClick: () => void }) {
  const messages = useArtifactMessages()
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-label={messages.edit.edit}
      title={messages.edit.edit}
      className="mr-0.5 size-8 px-0 text-muted-foreground hover:text-foreground @md:w-auto @md:px-2.5"
      onClick={onClick}
    >
      {/* Wrapped, so the button stays square while the label is folded. */}
      <span className="contents">
        <PencilLine aria-hidden="true" />
      </span>
      <span className="hidden @md:inline">{messages.edit.edit}</span>
    </Button>
  )
}

/** A sheet downloads as its workbook, built in the browser, or any of its sheets as CSV. */
function SheetDownloadMenu({ version }: { readonly version: ArtifactVersion }) {
  return <DownloadMenu options={useWorkbookDownloads(version, version.title)} />
}

/**
 * A video downloads as its MP4, in a project that renders it: beside More, and in it on a phone's
 * header, where the title needs the room. Both read the one export, so asking in either shows in
 * the other.
 */
function VideoExportActions({
  detail,
  chrome,
  version,
  past,
  onEdit,
}: {
  readonly detail: ArtifactDetail
  readonly chrome: ViewerChrome
  readonly version: ArtifactVersion
  readonly past: boolean
  /** Edit, which a phone's header folds into More before the MP4. */
  readonly onEdit?: (() => void) | undefined
}) {
  const exported = useVideoExport(version)
  const { view } = exported
  const entries =
    view.state === "loading" ? null : (
      <VideoExportEntries version={version} exported={exported} keepOpen />
    )

  return (
    <>
      <span className="hidden @md:contents">
        <VideoExportMenu version={version} exported={exported} />
      </span>
      <ArtifactMenu
        detail={detail}
        chrome={chrome}
        past={past}
        folded={
          onEdit ? (
            <>
              <VideoEditEntry onEdit={onEdit} />
              {entries ? <DropdownMenuSeparator className="my-1" /> : null}
              {entries}
            </>
          ) : (
            entries
          )
        }
        foldedMark={view.state === "rendering" ? <VideoExportMark view={view} /> : null}
      />
    </>
  )
}

/** A video's Edit, in More on a phone's header, where editing is the scenes' list. */
function VideoEditEntry({ onEdit }: { readonly onEdit: () => void }) {
  const messages = useArtifactMessages()
  return (
    <MenuAction
      icon={PencilLine}
      title={messages.edit.edit}
      detail={messages.videoEditor.editDetail}
      onSelect={onEdit}
    />
  )
}

/**
 * The header's More: *Reset page data* once a page keeps something for the reader, and *Delete*
 * for the artifact's owner. An observer keeps nothing in a page and deletes nothing, so it has
 * neither. A reset that fails says so beside the button; a delete, in its confirmation.
 *
 * A phone's header folds into it, first, actions a wider one shows beside it: `folded`, with
 * `foldedMark` on its button while one of them is at work. Both menus are in the header, and its
 * width shows one, as it shows the rest of what gives way.
 */
function ArtifactMenu({
  detail,
  chrome,
  past,
  folded = null,
  foldedMark = null,
}: {
  readonly detail: ArtifactDetail
  readonly chrome: ViewerChrome
  readonly past: boolean
  readonly folded?: ReactNode
  readonly foldedMark?: ReactNode
}) {
  const { viewer: messages, page } = useArtifactMessages()
  const { artifact, access } = detail
  const reset = usePageReset(detail, past)
  const [deleting, setDeleting] = useState(false)

  const deletable = access === "owner"
  const own = reset.available || deletable
  if (!own && !folded) return null

  const menu = (narrow: boolean) => (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        aria-label={messages.more}
        title={messages.more}
        className={HEADER_MENU_ACTION}
      >
        {reset.state === "working" ? (
          <LoaderCircle className="animate-spin" aria-hidden="true" />
        ) : narrow && foldedMark ? (
          foldedMark
        ) : (
          <MoreHorizontal aria-hidden="true" />
        )}
      </DropdownMenuTrigger>

      <DropdownMenuContent align="end" sideOffset={6} className="w-72 p-1.5">
        {narrow ? folded : null}

        {narrow && own ? <DropdownMenuSeparator className="my-1" /> : null}

        {reset.available ? (
          <MenuAction
            icon={RotateCcw}
            title={page.reset}
            detail={page.resetDetail(reset.count)}
            disabled={reset.state === "working"}
            onSelect={() => void reset.run()}
          />
        ) : null}

        {reset.available && deletable ? <DropdownMenuSeparator className="my-1" /> : null}

        {deletable ? (
          <MenuAction
            icon={Trash2}
            title={messages.delete}
            detail={messages.deleteDetail}
            destructive
            onSelect={() => setDeleting(true)}
          />
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )

  return (
    <span className="flex shrink-0 items-center gap-2">
      {reset.state === "failed" ? (
        <span role="status" className="hidden text-xs text-destructive @lg:inline">
          {page.resetFailed}
        </span>
      ) : null}

      {folded ? (
        <>
          <span className="contents @md:hidden">{menu(true)}</span>
          {own ? <span className="hidden @md:contents">{menu(false)}</span> : null}
        </>
      ) : (
        menu(false)
      )}

      {deletable ? (
        <DeleteDialog
          artifact={artifact}
          chrome={chrome}
          open={deleting}
          onOpenChange={setDeleting}
        />
      ) : null}
    </span>
  )
}

function EntryDownloadMenu({
  version,
  kind,
}: {
  readonly version: ArtifactVersion
  readonly kind: ArtifactKindName
}) {
  return <DownloadMenu options={useEntryDownloads(version, kind)} />
}

/**
 * The header's line: back on the full page, what the artifact is, its title, and its version, then
 * its actions and the full page.
 */
export function PageHeaderBar({
  chrome,
  editing = false,
  leading,
  title,
  accessory,
  children,
}: {
  readonly chrome: ViewerChrome
  /** The draft bar: full page gives way to the draft's actions on a narrow header. */
  readonly editing?: boolean
  /** What leads the title: the artifact's kind. */
  readonly leading?: ReactNode
  readonly title?: string
  /** What follows the title, such as the artifact's version. */
  readonly accessory?: ReactNode
  readonly children?: ReactNode
}) {
  const messages = useArtifactMessages().viewer
  return (
    <TooltipProvider delayDuration={400}>
      <header className="@container relative flex h-13 shrink-0 items-center gap-2 border-b border-border/60 px-2.5">
        {chrome.onBack ? (
          <HeaderButton label={messages.back} onClick={chrome.onBack}>
            <ArrowLeft />
          </HeaderButton>
        ) : null}
        <div className={cn("flex min-w-0 flex-1 items-center gap-2.5", !chrome.onBack && "pl-1")}>
          {chrome.withoutTitle ? null : leading}
          {title && !chrome.withoutTitle ? (
            <h2
              className="min-w-0 truncate text-[14.5px] leading-tight font-semibold tracking-[-0.01em] text-foreground"
              title={title}
            >
              {title}
            </h2>
          ) : null}
          {accessory}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {children}
          {chrome.fullPageHref ? (
            <HeaderLink
              to={chrome.fullPageHref}
              label={messages.openFullPage}
              {...(editing ? { className: "hidden @md:inline-flex" } : {})}
            >
              <Maximize2 />
            </HeaderLink>
          ) : null}
        </div>
      </header>
    </TooltipProvider>
  )
}

/**
 * Opens whom the artifact is shared with, for its owner to change and anyone else to read, with the
 * page's link to copy. A globe on it while anyone with the link may view it: whoever may change it
 * knows each change reaches the link's guests too.
 */
function ShareButton({
  artifactId,
  title,
  manage,
  pageLink,
}: {
  readonly artifactId: string
  readonly title: string
  readonly manage: boolean
  readonly pageLink?: (() => string) | undefined
}) {
  const messages = useArtifactMessages().share
  const [open, setOpen] = useState(false)
  const linkOn = useLinkOn(artifactId)
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="secondary"
        className="ml-1 h-8 gap-1.5 rounded-full px-3.5"
        title={linkOn ? messages.linkNotice : undefined}
        onClick={() => setOpen(true)}
      >
        {linkOn ? <Globe aria-hidden="true" className="size-3.5" /> : null}
        {messages.share}
      </Button>
      <ShareDialog
        artifactId={artifactId}
        title={title}
        manage={manage}
        pageLink={pageLink}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  )
}
