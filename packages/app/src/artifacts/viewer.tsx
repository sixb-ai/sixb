import { deleteArtifact, type GetArtifactResponse, isSixbApiError } from "@sixb/client"
import {
  getArtifactOptions,
  getArtifactQueryKey,
  getArtifactSharingOptions,
} from "@sixb/client/hooks"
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@sixb/ui/components"
import { useLocale } from "@sixb/ui/lib/i18n"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import {
  ArrowDownToLine,
  ArrowLeft,
  ArrowUpRight,
  Check,
  Globe,
  Link2,
  LoaderCircle,
  Maximize2,
  MoreHorizontal,
  PencilLine,
  Redo2,
  RefreshCw,
  RotateCcw,
  Trash2,
  TriangleAlert,
  Undo2,
  X,
} from "lucide-react"
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import { useCurrentUser } from "../session"
import { useSharedGuest } from "../shared-session"
import { useCopyFeedback } from "./copy-feedback"
import { DownloadMenu } from "./downloads"
import { type ArtifactDraft, EditSessionProvider, saveDraft } from "./edit-session"
import { MarkdownDocument } from "./editor/markdown-document"
import { formatFileSize } from "./file-size"
import { useFileName } from "./file-source"
import { FileTypeIcon, fileTypeOf } from "./file-type-icon"
import { ArtifactHolders } from "./holders"
import { type ArtifactKindName, ArtifactKindTile } from "./kind-icon"
import { LiveAvatars, LiveNotice, LiveSaveStatus } from "./live/header"
import { LiveArtifactProvider } from "./live/hooks"
import { type LiveView, useLiveView } from "./live/view"
import { useArtifactMessages } from "./messages"
import { resetPageState, usePageStateCount } from "./page-state"
import { downloadDocumentPdf } from "./pdf"
import { useArtifactPeople } from "./people"
import { type ArtifactMoved, ArtifactMovedError } from "./publish-edit"
import {
  type ArtifactVersion,
  holdsQueries,
  useArtifactUpdates,
  useArtifactVersion,
  useVersionQueries,
  versionFileSource,
} from "./queries"
import { ArtifactReferencesProvider } from "./references/references"
import { CanvasRenderer } from "./renderers/canvas/renderer"
import { DesignedDocumentRenderer, isDesignedDocument } from "./renderers/designed-document"
import { FileRenderer } from "./renderers/file"
import { ViewerLoading, ViewerNotice } from "./renderers/notice"
import { PageRenderer } from "./renderers/page"
import { useWorkbookDownloads } from "./renderers/sheet/downloads"
import { SheetRenderer } from "./renderers/sheet/sheet"
import { SlidesRenderer } from "./renderers/slides/slides"
import { VideoExportEntries, VideoExportMark, VideoExportMenu } from "./renderers/video/export"
import { useVideoExport } from "./renderers/video/export-state"
import { VideoRenderer } from "./renderers/video/renderer"
import { ShareDialog } from "./share-dialog"
import { type ArtifactTarget, artifactLink, type ViewerTarget } from "./target"
import { VersionMenu } from "./version-menu"
import { ArtifactViewProvider } from "./view-context"

export interface ViewerChrome {
  /** Show a close button that calls this. */
  readonly onClose?: () => void
  /** Show a back button that calls this, on the full page. */
  readonly onBack?: () => void
  /** Where "open full page" goes, as a route in the app; omitted on the full page itself. */
  readonly fullPageHref?: string
  /** No link to the artifact's own page to copy: its reader cannot open it there. */
  readonly withoutPageLink?: boolean
  /**
   * No kind or title before the header's actions: the page around it shows what the artifact is.
   * The header keeps the rest, editing's undo, redo, save state and Done among it.
   */
  readonly withoutTitle?: boolean
}

/** An artifact or a file under its header. One viewer serves the panel, the dialog, and the page. */
export function Viewer({
  target,
  onTargetChange,
  onOpenReference = onTargetChange,
  chrome = {},
  defaultEditing = false,
  className,
}: {
  readonly target: ViewerTarget
  readonly onTargetChange: (target: ViewerTarget) => void
  /** Opens an artifact this one shows or links to; a host can remember the way back. */
  readonly onOpenReference?: (target: ArtifactTarget) => void
  readonly chrome?: ViewerChrome
  /** Starts editing as the header's Edit does, once the reader may change the artifact. */
  readonly defaultEditing?: boolean
  readonly className?: string
}) {
  // Its own tooltips, as the app's shell gives them, for a page that has no shell around it: an
  // app's own page, or an artifact's, whose editors would otherwise fail to open.
  return (
    <TooltipProvider>
      <div className={cn("flex h-full min-h-0 min-w-0 flex-col bg-background", className)}>
        {target.type === "artifact" ? (
          // A link to another artifact opens it here, in place of this one.
          <ArtifactReferencesProvider open={onOpenReference}>
            {/* An edit belongs to its artifact: another one opens without it. */}
            <ArtifactView
              key={target.artifactId}
              target={target}
              onTargetChange={onTargetChange}
              chrome={chrome}
              defaultEditing={defaultEditing}
            />
          </ArtifactReferencesProvider>
        ) : (
          <>
            <FileHeader target={target} chrome={chrome} />
            <FileRenderer source={target.source} />
          </>
        )}
      </div>
    </TooltipProvider>
  )
}

function ArtifactView({
  target,
  onTargetChange,
  chrome,
  defaultEditing,
}: {
  readonly target: ArtifactTarget
  readonly onTargetChange: (target: ViewerTarget) => void
  readonly chrome: ViewerChrome
  readonly defaultEditing: boolean
}) {
  const messages = useArtifactMessages().viewer
  const artifactQuery = useQuery({
    ...getArtifactOptions({ path: { artifactId: target.artifactId } }),
    retry: false,
  })
  const detail = artifactQuery.data
  // What someone else saves, the Agent writes, or a version created shows here as it happens.
  useArtifactUpdates(target.artifactId)

  // While the reader edits, the view holds the version as editing found it: a change made
  // meanwhile is announced over the draft, never shown under it.
  const editedVersion = useState<ArtifactVersion | null>(null)
  const versionNumber = target.version ?? detail?.artifact.latestVersion

  const versionQuery = useArtifactVersion(target.artifactId, versionNumber ?? "latest", {
    enabled: versionNumber !== undefined,
    // The latest version is read again as soon as the artifact is past what it was read at.
    ...(detail && versionNumber === detail.artifact.latestVersion
      ? { revision: detail.artifact.revision }
      : {}),
  })
  const shown = editedVersion[0] ?? versionQuery.data
  // A read again that fails leaves what was read: only an artifact gone, or never read, is an error.
  const error =
    (detail && !isGone(artifactQuery.error) ? null : artifactQuery.error) ??
    (shown ? null : versionQuery.error)
  const edit = useArtifactEdit(target, detail, shown, onTargetChange, editedVersion)
  const guarded = edit.guard(chrome)
  // A canvas's latest version, a document's and a video's, is held live: everyone's changes show
  // as they make them, and editing it changes it for everyone at once. A Markdown document is
  // typed into as it is shown, with no editing to start.
  const designed = !!shown && isDesignedDocument(shown)
  const markdown = detail?.artifact.kind === "document" && !!shown && !designed
  const liveKind = detail ? liveKindOf(detail.artifact.kind) : null
  const shownLive = !!detail && !!liveKind && versionNumber === detail.artifact.latestVersion
  const liveView = useLiveView(shownLive ? target.artifactId : null, liveKind ?? "canvas")

  // Opened to edit, it starts editing as Edit would, once the reader may: a live one once its
  // document holds it, never as a draft while its live view is still to come. Once only: Done
  // leaves editing for good, as on the artifact's page.
  const start =
    markdown && liveView && !liveView.state.left ? undefined : startEditing(edit, liveView)
  const opensEditing = useRef(defaultEditing)
  const startsOpened = shownLive && !liveView ? undefined : start
  useEffect(() => {
    if (!opensEditing.current || !startsOpened) return

    opensEditing.current = false
    startsOpened()
  }, [startsOpened])

  if (error || (artifactQuery.isSuccess && !detail)) {
    return (
      <>
        <ViewerBar chrome={chrome} />
        <LoadFailure error={error} />
      </>
    )
  }
  if (!detail || !shown) {
    return (
      <>
        <ViewerBar chrome={chrome} />
        <ViewerLoading label={messages.loading} />
      </>
    )
  }

  const version = shown
  const kind = detail.artifact.kind
  return (
    <>
      <ArtifactHeader
        target={target}
        detail={detail}
        version={version}
        chrome={guarded}
        edit={edit}
        liveView={liveView}
        onVersionChange={(next) =>
          onTargetChange({
            type: "artifact",
            artifactId: target.artifactId,
            ...(next === detail.artifact.latestVersion ? {} : { version: next }),
          })
        }
      />
      {edit.saving.state === "moved" || edit.saving.state === "failed" ? (
        <EditNotice edit={edit} />
      ) : null}
      {edit.savedShared ? <SavedSharedNotice /> : null}
      {liveView?.notice ? <LiveNotice reason={liveView.notice} /> : null}
      <EditSessionProvider
        editing={edit.editing || !!liveView?.editing}
        report={edit.report}
        start={start}
      >
        <LiveArtifactProvider artifact={liveView?.live ?? null}>
          <ArtifactViewProvider
            value={{
              access: detail.access,
              latestVersion: detail.artifact.latestVersion,
              revision: detail.artifact.revision,
            }}
          >
            <ArtifactBody
              key={bodyKey(version, kind, target.part)}
              version={version}
              kind={kind}
              latestVersion={detail.artifact.latestVersion}
              part={target.part}
            />
          </ArtifactViewProvider>
        </LiveArtifactProvider>
      </EditSessionProvider>
      <DiscardDialog edit={edit} />
    </>
  )
}

/**
 * Why the artifact can't be shown: it isn't shared with the reader, it no longer exists, or
 * reading it failed.
 */
function LoadFailure({ error }: { readonly error: unknown }) {
  const messages = useArtifactMessages().viewer
  const refusal = isSixbApiError(error) ? error : null

  if (refusal?.code === "not_shared") {
    return <ViewerNotice title={messages.notShared} description={messages.notSharedDescription} />
  }

  if (refusal?.status === 404) {
    return <ViewerNotice title={messages.notFound} description={messages.notFoundDescription} />
  }

  return (
    <ViewerNotice
      title={messages.loadFailed}
      {...(refusal?.status === 501 ? { description: messages.storageUnavailable } : {})}
    />
  )
}

/** Whether a read failed because the artifact is gone for the reader: deleted, or not shared. */
function isGone(error: unknown): boolean {
  return isSixbApiError(error) && (error.status === 404 || error.code === "not_shared")
}

/** The kinds a reader edits in place; the rest are the Agent's to change. */
const EDITABLE_KINDS: ReadonlySet<ArtifactKindName> = new Set(["sheet", "canvas"])

type SaveState =
  | { readonly state: "idle" | "saving" }
  /** `refused`: why publishing refused the draft, in its words, when it did. */
  | { readonly state: "failed"; readonly refused?: string }
  | { readonly state: "moved"; readonly latest: ArtifactMoved }

/** Editing the version shown: whether it can be, the draft, and saving it as the latest. */
interface ArtifactEdit {
  /** Whether the reader may edit what is shown: the latest version of a kind that edits. */
  readonly available: boolean
  /** A save just published to an artifact the reader shares through a conversation. */
  readonly savedShared: boolean
  readonly editing: boolean
  readonly changed: boolean
  readonly saving: SaveState
  /** Takes back the draft's last change; absent when there is none. */
  readonly undo?: () => void
  readonly redo?: () => void
  readonly start: () => void
  readonly report: (draft: ArtifactDraft | null) => void
  /** Saves the draft as the latest; over `baseRevision`, when the reader chose to. */
  readonly save: (baseRevision?: number) => Promise<void>
  /** Leaves editing, asking first when the draft has changes. */
  readonly discard: () => void
  /** Leaves editing for the latest version, the draft dropped. */
  readonly openLatest: () => void
  /** Whether the discard confirmation is open, and what it continues with. */
  readonly confirming: (() => void) | null
  readonly confirm: (then: (() => void) | null) => void
  /** The header's close and back, asking first when the draft has changes. */
  readonly guard: (chrome: ViewerChrome) => ViewerChrome
}

function useArtifactEdit(
  target: ArtifactTarget,
  detail: ArtifactDetail | undefined,
  version: ArtifactVersion | undefined,
  onTargetChange: (target: ViewerTarget) => void,
  /** The version being edited, as editing found it, which the view holds to; null while not. */
  [edited, setEdited]: readonly [ArtifactVersion | null, (version: ArtifactVersion | null) => void]
): ArtifactEdit {
  const queries = useQueryClient()
  const editing = edited !== null
  const [draft, setDraft] = useState<ArtifactDraft | null>(null)
  const [state, setSaving] = useState<SaveState>({ state: "idle" })
  const [confirming, setConfirming] = useState<(() => void) | null>(null)
  const [savedShared, setSavedShared] = useState(false)
  const artifact = detail?.artifact
  // Its owner and the participants of a conversation that shares it publish; an observer reads.
  const canPublish = detail?.access === "owner" || detail?.access === "update"
  // A live sheet's rows are each reader's, read from its query: there is nothing in it to edit.
  const live =
    version?.outline.kind === "sheet" && version.outline.sheets.some((sheet) => sheet.query)
  const available =
    !!artifact &&
    !!version &&
    EDITABLE_KINDS.has(artifact.kind) &&
    version.version === artifact.latestVersion &&
    !live &&
    canPublish
  const changed = editing && !!draft?.changed

  // A change made while the reader edits is announced at once, as a save would meet it: with the
  // same choices, and the header's Save saving over it.
  const arrived =
    edited && artifact && artifact.revision > edited.revision
      ? detail?.versions.find((entry) => entry.version === artifact.latestVersion)
      : undefined
  const saving: SaveState =
    arrived &&
    artifact &&
    (state.state === "idle" ||
      state.state === "failed" ||
      (state.state === "moved" && state.latest.revision < artifact.revision))
      ? {
          state: "moved",
          latest: {
            version: arrived.version,
            revision: artifact.revision,
            author: arrived.author,
            ...(arrived.frozenBy ? { frozenBy: arrived.frozenBy } : {}),
          },
        }
      : state

  const stop = useCallback(() => {
    setEdited(null)
    setDraft(null)
    setSaving({ state: "idle" })
  }, [setEdited])

  const save = useCallback(
    async (over?: number) => {
      if (!version || !draft?.changed || saving.state === "saving") return
      // Once a save has met a later change, saving again is saving over it, as the notice says.
      const baseRevision = over ?? (saving.state === "moved" ? saving.latest.revision : undefined)
      setSaving({ state: "saving" })
      try {
        await saveDraft(queries, version, draft, baseRevision === undefined ? {} : { baseRevision })
        // The artifact's latest version holds what was just saved: the view moves to it.
        await queries.invalidateQueries({
          queryKey: getArtifactQueryKey({ path: { artifactId: version.artifactId } }),
        })
        void queries.invalidateQueries({
          predicate: (query) =>
            (query.queryKey[0] as { _id?: string } | undefined)?._id === "listArtifacts",
        })
        stop()
        // Someone else's artifact, saved through a conversation: say who sees the change.
        setSavedShared(detail?.access === "update")
        onTargetChange({ type: "artifact", artifactId: version.artifactId })
      } catch (error) {
        const refused = publishRefusal(error)
        setSaving(
          error instanceof ArtifactMovedError
            ? { state: "moved", latest: error.latest }
            : { state: "failed", ...(refused ? { refused } : {}) }
        )
      }
    },
    [version, draft, saving, queries, stop, onTargetChange, detail?.access]
  )

  // The confirmation says its piece and goes.
  useEffect(() => {
    if (!savedShared) return
    const timer = window.setTimeout(() => setSavedShared(false), 5_000)
    return () => window.clearTimeout(timer)
  }, [savedShared])

  // ⌘S saves, as an editor's does; leaving the page with changes asks first.
  useEffect(() => {
    if (!editing) return
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
        event.preventDefault()
        void save()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [editing, save])
  useEffect(() => {
    if (!changed) return
    const onLeave = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", onLeave)
    return () => window.removeEventListener("beforeunload", onLeave)
  }, [changed])

  const ask = (then: () => void) => (changed ? setConfirming(() => then) : then())
  return {
    available,
    editing,
    changed,
    saving,
    savedShared,
    ...(editing && draft?.undo ? { undo: draft.undo } : {}),
    ...(editing && draft?.redo ? { redo: draft.redo } : {}),
    start: () => {
      if (!version) return
      setSaving({ state: "idle" })
      setEdited(version)
    },
    report: setDraft,
    save,
    discard: () => ask(stop),
    openLatest: () => {
      stop()
      void queries.invalidateQueries({
        queryKey: getArtifactQueryKey({ path: { artifactId: target.artifactId } }),
      })
      onTargetChange({ type: "artifact", artifactId: target.artifactId })
    },
    confirming,
    confirm: setConfirming,
    guard: (chrome) => ({
      ...chrome,
      ...(chrome.onClose ? { onClose: () => ask(chrome.onClose as () => void) } : {}),
      ...(chrome.onBack ? { onBack: () => ask(chrome.onBack as () => void) } : {}),
    }),
  }
}

/** Why publishing refused a save, in its words: a draft its rules don't take. */
function publishRefusal(error: unknown): string | undefined {
  if (!isSixbApiError(error) || error.code !== "invalid_artifact") return undefined
  const said = (error.body as { error?: unknown } | null)?.error
  return typeof said === "string" ? said.replace(/^\[Sixb\] /, "") : undefined
}

/** Under the header, when a save didn't go through: why, and what the reader can do. */
function EditNotice({ edit }: { readonly edit: ArtifactEdit }) {
  const messages = useArtifactMessages().edit
  const user = useCurrentUser()
  const nameOf = useArtifactPeople()
  const moved = edit.saving.state === "moved" ? edit.saving.latest : null
  // Who made the change met: whoever created the version, else whoever last wrote it.
  const by = moved ? (moved.frozenBy ?? moved.author) : null
  const byYou = by?.type === "user" && by.id === user?.id
  const who = by ? (nameOf(by) ?? null) : null
  const refused = edit.saving.state === "failed" ? edit.saving.refused : undefined
  return (
    <div
      role="alert"
      className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-[color-mix(in_oklab,var(--warning)_30%,var(--border))] bg-[color-mix(in_oklab,var(--warning)_9%,var(--background))] px-4 py-2.5 text-[13px]"
    >
      <TriangleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">
          {moved
            ? moved.frozenBy
              ? messages.created(moved.version, who, byYou)
              : messages.changed(who, byYou)
            : refused
              ? messages.saveRefused
              : messages.saveFailed}
        </p>
        {moved ? (
          <p className="text-muted-foreground">
            {moved.frozenBy
              ? messages.createdDescription(moved.version)
              : messages.changedDescription}
          </p>
        ) : null}
        {refused ? <p className="text-muted-foreground">{refused}</p> : null}
      </div>
      {moved ? (
        <div className="flex shrink-0 items-center gap-2">
          <Button size="sm" variant="outline" onClick={edit.openLatest}>
            {messages.openLatest}
          </Button>
          <Button size="sm" onClick={() => void edit.save(moved.revision)}>
            {messages.saveAnyway}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

/** Under the header for a moment after a save that everyone in the conversation now sees. */
function SavedSharedNotice() {
  const messages = useArtifactMessages().edit
  return (
    <p
      role="status"
      className="flex shrink-0 items-center gap-2 border-b border-border/60 bg-muted/40 px-4 py-2 text-[13px] text-muted-foreground animate-in fade-in-0 duration-200"
    >
      <Check className="size-4 shrink-0 text-primary" aria-hidden="true" />
      {messages.savedShared}
    </p>
  )
}

/** Asks before a draft with changes is dropped: by Discard, or by closing the viewer. */
function DiscardDialog({ edit }: { readonly edit: ArtifactEdit }) {
  const messages = useArtifactMessages().edit
  return (
    <AlertDialog
      open={edit.confirming !== null}
      onOpenChange={(open) => {
        if (!open) edit.confirm(null)
      }}
    >
      <AlertDialogContent size="sm">
        <AlertDialogHeader>
          <AlertDialogTitle>{messages.discardTitle}</AlertDialogTitle>
          <AlertDialogDescription>{messages.discardDescription}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{messages.keepEditing}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              const then = edit.confirming
              edit.confirm(null)
              then?.()
            }}
          >
            {messages.discard}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/**
 * A renderer holds the reader's place in what it shows, so another artifact or version starts
 * afresh, and so does another part of a sheet or deck, which opens at its part. A document
 * scrolls to its part in place.
 */
function bodyKey(version: ArtifactVersion, kind: ArtifactKindName, part?: string): string {
  const at = `${version.artifactId}@${version.version}`
  return kind === "document" ? at : `${at}#${part ?? ""}`
}

/** The kind's renderer for one version. */
function ArtifactBody({
  version,
  kind,
  latestVersion,
  part,
}: {
  readonly version: ArtifactVersion
  readonly kind: ArtifactKindName
  readonly latestVersion: number
  readonly part?: string
}) {
  const messages = useArtifactMessages()
  switch (kind) {
    case "document":
      return isDesignedDocument(version) ? (
        <DesignedDocumentRenderer version={version} {...(part ? { part } : {})} />
      ) : (
        <MarkdownDocument version={version} latestVersion={latestVersion} part={part} />
      )
    case "sheet":
      return <SheetRenderer version={version} part={part} />
    case "slides":
      return <SlidesRenderer version={version} part={part} />
    case "page":
      return <PageRenderer version={version} />
    case "canvas":
      return <CanvasRenderer version={version} {...(part ? { part } : {})} />
    case "video":
      return <VideoRenderer version={version} {...(part ? { part } : {})} />
    case "file": {
      const source = versionFileSource(version, version.entry)
      return source ? (
        <FileRenderer source={source} />
      ) : (
        <ViewerNotice title={messages.viewer.loadFailed} />
      )
    }
  }
}

type ArtifactDetail = GetArtifactResponse

function ArtifactHeader({
  target,
  detail,
  version,
  chrome,
  edit,
  liveView,
  onVersionChange,
}: {
  readonly target: ArtifactTarget
  readonly detail: ArtifactDetail
  readonly version: ArtifactVersion
  readonly chrome: ViewerChrome
  readonly edit: ArtifactEdit
  readonly liveView: LiveView | null
  readonly onVersionChange: (version: number) => void
}) {
  const messages = useArtifactMessages()
  // A shared link's guest has no link to pass on: the artifact's page opens nothing for anyone else.
  const sharedGuest = useSharedGuest()
  const guest = sharedGuest !== null
  const { artifact } = detail
  // A link to this artifact shows its guest the latest version alone: there is no other to pick.
  const latestOnly = sharedGuest?.destinationPath === `/artifacts/${artifact.id}`
  const live = holdsQueries(version)
  // A canvas held live is edited live, not as a draft the header saves: until its document holds
  // it, Edit waits. Only one the server never holds live is edited as a draft.
  const heldLive = !!liveView && !liveView.state.left
  // A Markdown document held live is typed into as it is shown: there is no editing to start.
  const typedInto = artifact.kind === "document" && !isDesignedDocument(version)
  // A phone's header folds a video's Edit into More, with its MP4, so the title keeps its room.
  const videoEdit =
    artifact.kind === "video" && heldLive && liveView.editable ? liveView.start : undefined
  // A canvas is edited where it is read, its undo and redo in the header beside the rest.
  const editsCanvas = artifact.kind === "canvas" && heldLive && liveView.editing
  // The page's own link, which a phone's header folds into More, so Share keeps its words.
  const pageLink =
    chrome.withoutPageLink || guest
      ? undefined
      : () => artifactLink(target, artifact.latestVersion, location.origin)
  if (liveView?.editing && !editsCanvas) {
    return <LiveEditBar chrome={chrome} detail={detail} version={version} liveView={liveView} />
  }
  if (edit.editing) {
    // The draft bar: what is being edited, Discard, and Save. As the header narrows, down to a
    // phone's dialog, the state and Discard fold to icons, and the kind and full page give way, so
    // Save and Close stay in view.
    const saving = edit.saving.state === "saving"
    const state = edit.changed ? messages.edit.unsaved : messages.edit.editing
    const saveLabel = saving ? messages.edit.saving : messages.edit.save
    return (
      <ViewerBar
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
          <div className="mr-1 flex items-center">
            <HeaderButton
              label={messages.edit.undo}
              onClick={edit.undo}
              disabled={!edit.undo || saving}
            >
              <Undo2 />
            </HeaderButton>
            <HeaderButton
              label={messages.edit.redo}
              onClick={edit.redo}
              disabled={!edit.redo || saving}
            >
              <Redo2 />
            </HeaderButton>
          </div>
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
          <Button
            size="sm"
            onClick={() => void edit.save()}
            disabled={!edit.changed || saving}
            aria-keyshortcuts="Meta+S Control+S"
            aria-label={saveLabel}
          >
            {saving ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
            {saveLabel}
          </Button>
        </div>
      </ViewerBar>
    )
  }
  // As the header narrows to a phone's, the kind, Edit's label and the Live dot, which Refresh
  // stands for beside it, give way, then the object that holds it, so nothing covers an action.
  return (
    <ViewerBar
      chrome={chrome}
      leading={
        <span className="hidden @md:contents">
          <ArtifactKindTile kind={artifact.kind} label={messages.kinds[artifact.kind]} />
        </span>
      }
      title={version.title}
      accessory={
        <>
          {latestOnly ? null : (
            <VersionMenu
              detail={detail}
              version={version}
              onVersionChange={onVersionChange}
              onRestored={() => onVersionChange(artifact.latestVersion)}
            />
          )}
          <span className="hidden @sm:contents">
            <ArtifactHolders artifactId={artifact.id} />
          </span>
          {detail.access === "update" && !guest ? <LinkGlobe artifactId={artifact.id} /> : null}
          {live ? <LiveStatus version={version} /> : null}
          {heldLive && (editsCanvas || liveView.state.connection === "offline") ? (
            <LiveSaveStatus state={liveView.state} />
          ) : null}
          {liveView ? <LiveAvatars live={liveView.live} /> : null}
        </>
      }
    >
      {live ? <RefreshButton version={version} /> : null}
      {heldLive ? (
        videoEdit ? (
          <span className="hidden @md:contents">
            <EditButton onClick={videoEdit} />
          </span>
        ) : editsCanvas ? (
          <LiveUndo liveView={liveView} />
        ) : liveView.editable && !typedInto ? (
          <EditButton onClick={liveView.start} />
        ) : !liveView.state.synced && edit.available ? (
          <Button size="sm" variant="ghost" className="mr-0.5 text-muted-foreground" disabled>
            <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden="true" />
            {messages.live.connecting}
          </Button>
        ) : null
      ) : edit.available ? (
        <EditButton onClick={edit.start} />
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
          onEdit={videoEdit}
          pageLink={pageLink}
        />
      ) : (
        <ArtifactMenu
          detail={detail}
          chrome={chrome}
          folded={
            videoEdit || pageLink ? (
              <>
                {videoEdit ? <VideoEditEntry onEdit={videoEdit} /> : null}
                {pageLink ? <CopyLinkEntry link={pageLink} /> : null}
              </>
            ) : null
          }
        />
      )}
      {pageLink ? (
        <span className="hidden @md:contents">
          <CopyLinkButton link={pageLink} />
        </span>
      ) : null}
      {detail.access === "owner" && !guest ? (
        <ShareButton artifact={artifact} title={version.title} />
      ) : null}
    </ViewerBar>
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
    <ViewerBar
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
    </ViewerBar>
  )
}

/** This reader's own undo and redo on an artifact edited live. */
function LiveUndo({ liveView }: { readonly liveView: LiveView }) {
  const messages = useArtifactMessages().edit
  return (
    <div className="mr-1 flex items-center">
      <HeaderButton label={messages.undo} onClick={liveView.undo} disabled={!liveView.history.undo}>
        <Undo2 />
      </HeaderButton>
      <HeaderButton label={messages.redo} onClick={liveView.redo} disabled={!liveView.history.redo}>
        <Redo2 />
      </HeaderButton>
    </div>
  )
}

/** Whom a link reaches changes rarely; the Share dialog reads it again when it changes it. */
/** How long the header trusts whether the artifact's link is on, before reading it again. */
const LINK_STALE_MS = 60_000

/** Whether anyone with a link may view the artifact, for whoever may change it. */
function useLinkOn(artifactId: string): boolean {
  const sharing = useQuery({
    ...getArtifactSharingOptions({ path: { artifactId } }),
    staleTime: LINK_STALE_MS,
    retry: false,
  })
  return (sharing.data?.links.length ?? 0) > 0
}

/**
 * While anyone with a link may view the artifact, an editor sees a globe beside its title: each
 * change they make reaches the link's guests too. Its owner sees it on Share.
 */
function LinkGlobe({ artifactId }: { readonly artifactId: string }) {
  const messages = useArtifactMessages().share
  if (!useLinkOn(artifactId)) return null

  return (
    <HeaderTooltip label={messages.linkNotice}>
      <span
        role="img"
        tabIndex={0}
        aria-label={messages.linkNotice}
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Globe aria-hidden="true" className="size-3.5" />
      </span>
    </HeaderTooltip>
  )
}

/**
 * Says a version's data is live, and when the reader last read it, in their time zone: the time
 * alone on the day, the date with it after. A narrow header keeps its dot, the words in its title;
 * a phone's leaves it to Refresh.
 */
function LiveStatus({ version }: { readonly version: ArtifactVersion }) {
  const messages = useArtifactMessages().viewer
  const locale = useLocale()
  const { readAt } = useVersionQueries(version)

  const read = readAt === null ? null : new Date(readAt)
  const sameDay = read?.toDateString() === new Date().toDateString()
  const time = read?.toLocaleString(locale, {
    ...(sameDay ? {} : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  })
  const label = time ? messages.liveAt(time) : messages.live
  const detail = messages.liveDetail(
    read?.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })
  )

  return (
    <span
      title={detail}
      data-live=""
      className="hidden h-5 shrink-0 items-center gap-1.5 rounded-full bg-[color-mix(in_oklab,var(--success)_10%,transparent)] px-[7px] py-0.5 text-xs font-medium whitespace-nowrap text-success tabular-nums @md:flex @lg:px-2"
    >
      <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
      <span className="sr-only @lg:not-sr-only">{label}</span>
    </span>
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

/** Reads every query of the version again, its icon turning while one is read. */
function RefreshButton({ version }: { readonly version: ArtifactVersion }) {
  const messages = useArtifactMessages().viewer
  const { refreshing, refresh } = useVersionQueries(version)
  return (
    <HeaderButton label={messages.refresh} onClick={refresh}>
      <RefreshCw className={cn(refreshing && "animate-spin motion-reduce:animate-none")} />
    </HeaderButton>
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
  onEdit,
  pageLink,
}: {
  readonly detail: ArtifactDetail
  readonly chrome: ViewerChrome
  readonly version: ArtifactVersion
  /** Edit, which a phone's header folds into More before the MP4. */
  readonly onEdit?: (() => void) | undefined
  /** The page's link, which a phone's header folds into More after the MP4. */
  readonly pageLink?: (() => string) | undefined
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
        folded={
          <>
            {onEdit ? <VideoEditEntry onEdit={onEdit} /> : null}
            {onEdit && entries ? <DropdownMenuSeparator className="my-1" /> : null}
            {entries}
            {pageLink ? (
              <>
                {onEdit || entries ? <DropdownMenuSeparator className="my-1" /> : null}
                <CopyLinkEntry link={pageLink} />
              </>
            ) : null}
          </>
        }
        foldedMark={view.state === "rendering" ? <VideoExportMark view={view} /> : null}
      />
    </>
  )
}

/** The page's link, in More on a phone's header, which copies it as the header's button does. */
function CopyLinkEntry({ link }: { readonly link: () => string }) {
  const messages = useArtifactMessages().viewer
  const { copy } = useCopyFeedback()
  return <MenuAction icon={Link2} title={messages.copyLink} onSelect={() => void copy(link())} />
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
  folded = null,
  foldedMark = null,
}: {
  readonly detail: ArtifactDetail
  readonly chrome: ViewerChrome
  readonly folded?: ReactNode
  readonly foldedMark?: ReactNode
}) {
  const { viewer: messages, page } = useArtifactMessages()
  const queries = useQueryClient()
  const { artifact, access } = detail
  const count = usePageStateCount(artifact.id)
  const [reset, setReset] = useState<"idle" | "working" | "failed">("idle")
  const [deleting, setDeleting] = useState(false)

  const resettable =
    artifact.kind === "page" && access !== "read" && (count > 0 || reset === "working")
  const deletable = access === "owner"
  const own = resettable || deletable
  if (!own && !folded) return null

  const resetData = async () => {
    setReset("working")
    try {
      await resetPageState(queries, artifact.id)
      setReset("idle")
    } catch (error) {
      console.warn("[SixbApp] Could not reset the page's data:", error)
      setReset("failed")
    }
  }

  const menu = (narrow: boolean) => (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        aria-label={messages.more}
        title={messages.more}
        className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-muted data-[state=open]:text-foreground [&_svg]:size-[17px] [&_svg]:stroke-[1.75]"
      >
        {reset === "working" ? (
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

        {resettable ? (
          <MenuAction
            icon={RotateCcw}
            title={page.reset}
            detail={page.resetDetail(count)}
            disabled={reset === "working"}
            onSelect={() => void resetData()}
          />
        ) : null}

        {resettable && deletable ? <DropdownMenuSeparator className="my-1" /> : null}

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
      {reset === "failed" ? (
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

/** An entry of the header's More: what it does, and a line on what that means. */
function MenuAction({
  icon: Icon,
  title,
  detail,
  destructive = false,
  disabled = false,
  onSelect,
}: {
  readonly icon: typeof Trash2
  readonly title: string
  readonly detail?: string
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
        {detail ? (
          <span className="text-xs leading-snug text-muted-foreground">{detail}</span>
        ) : null}
      </span>
    </DropdownMenuItem>
  )
}

/**
 * Asks before the owner deletes the artifact, which takes it from every conversation that shares
 * it. Deleted, the viewer closes, or goes back on the full page.
 */
function DeleteDialog({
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
    ;(chrome.onClose ?? chrome.onBack)?.()

    // Lists drop it; a viewer still on it reads that it is gone.
    void queries.invalidateQueries({
      predicate: (query) =>
        (query.queryKey[0] as { _id?: string } | undefined)?._id === "listArtifacts",
    })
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
 * A document or a file downloads as its entry. A deck's, a page's or a video's entry is only its
 * markup, no file the reader wants on its own without the files beside it, and neither is a
 * designed document's: it downloads as its PDF alone.
 */
function EntryDownloadMenu({
  version,
  kind,
}: {
  readonly version: ArtifactVersion
  readonly kind: ArtifactKindName
}) {
  const messages = useArtifactMessages()
  const locale = useLocale()
  const source =
    kind === "slides" || kind === "page" || kind === "canvas" || kind === "video"
      ? null
      : versionFileSource(version, version.entry)
  if (!source) return null
  return (
    <DownloadMenu
      options={
        // A designed document prints to PDF, in a project that can print it.
        version.printable
          ? [
              {
                key: "pdf",
                type: "pdf",
                title: messages.document.pdf,
                detail: messages.document.pdfDetail,
                run: () => downloadDocumentPdf(version),
              },
            ]
          : isDesignedDocument(version)
            ? []
            : [
                {
                  key: "entry",
                  type: fileTypeOf(source.name),
                  title: source.name,
                  detail: formatFileSize(source.fileRef.sizeBytes, locale, messages.files),
                  href: source.downloadUrl,
                  fileName: source.name,
                },
              ]
      }
    />
  )
}

function FileHeader({
  target,
  chrome,
}: {
  readonly target: Extract<ViewerTarget, { type: "file" }>
  readonly chrome: ViewerChrome
}) {
  const messages = useArtifactMessages()
  const locale = useLocale()
  const { source } = target
  const name = useFileName(source)
  return (
    <ViewerBar
      chrome={chrome}
      leading={<FileTypeIcon type={fileTypeOf(name)} height={24} />}
      title={name}
      accessory={
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {formatFileSize(source.fileRef.sizeBytes, locale, messages.files)}
        </span>
      }
    >
      <HeaderLink
        href={source.inlineUrl}
        target="_blank"
        label={messages.viewer.openInNewTab(name)}
      >
        <ArrowUpRight />
      </HeaderLink>
      <HeaderLink href={source.downloadUrl} download={name} label={messages.viewer.download(name)}>
        <ArrowDownToLine />
      </HeaderLink>
    </ViewerBar>
  )
}

/**
 * The header, on one line: back on the full page, what the artifact is, its title, and its version,
 * then its actions, full page, and close.
 */
function ViewerBar({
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
  /** What leads the title: an artifact's kind, or a file's type. */
  readonly leading?: ReactNode
  readonly title?: string
  /** What follows the title: an artifact's version, or a file's size. */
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
          {chrome.onClose ? (
            <>
              <span className="mx-1.5 h-5 w-px bg-border" aria-hidden="true" />
              <HeaderButton label={messages.close} onClick={chrome.onClose}>
                <X />
              </HeaderButton>
            </>
          ) : null}
        </div>
      </header>
    </TooltipProvider>
  )
}

const HEADER_ACTION =
  "inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-[17px] [&_svg]:stroke-[1.75]"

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

function HeaderButton({
  label,
  onClick,
  disabled = false,
  children,
}: {
  readonly label: string
  readonly onClick?: (() => void) | undefined
  readonly disabled?: boolean
  readonly children: ReactNode
}) {
  return (
    <HeaderTooltip label={label}>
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
function HeaderLink({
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

/**
 * Opens whom the artifact is shared with, for its owner to change: a globe on it while anyone
 * with the link may view it.
 */
function ShareButton({
  artifact,
  title,
}: {
  readonly artifact: ArtifactDetail["artifact"]
  readonly title: string
}) {
  const messages = useArtifactMessages().share
  const [open, setOpen] = useState(false)
  const linkOn = useLinkOn(artifact.id)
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
        artifactId={artifact.id}
        title={title}
        owner={artifact.owner}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  )
}

/** Copies a link to the artifact's page, and says so for a moment. */
function CopyLinkButton({ link }: { readonly link: () => string }) {
  const messages = useArtifactMessages().viewer
  const { copied, copy } = useCopyFeedback()
  const label = copied ? messages.linkCopied : messages.copyLink
  return (
    <HeaderButton
      label={label}
      onClick={() => {
        copy(link())
      }}
    >
      {copied ? <Check /> : <Link2 />}
    </HeaderButton>
  )
}

/** How an artifact of a kind is edited live, if it is. */
function liveKindOf(kind: ArtifactKindName): "canvas" | "document" | "video" | null {
  return kind === "canvas" || kind === "document" || kind === "video" ? kind : null
}

/**
 * What starts editing from within the artifact: the header's Edit, live or as a draft, while the
 * reader may change it and is not editing it already.
 */
function startEditing(edit: ArtifactEdit, liveView: LiveView | null): (() => void) | undefined {
  if (edit.editing || liveView?.editing) return undefined
  if (liveView && !liveView.state.left) return liveView.editable ? liveView.start : undefined
  return edit.available ? edit.start : undefined
}
