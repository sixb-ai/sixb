import { isSixbApiError } from "@sixb/client"
import { getArtifactOptions } from "@sixb/client/hooks"
import type { ArtifactVersionRef } from "@sixb/core/artifacts"
import { Button, TooltipProvider } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useQuery } from "@tanstack/react-query"
import { History } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import {
  DiscardDialog,
  EditNotice,
  SavedSharedNotice,
  startEditing,
  useArtifactEdit,
} from "./artifact-edit"
import { EditSessionProvider } from "./edit-session"
import { MarkdownDocument } from "./editor/markdown-document"
import { versionAddress } from "./file-source"
import type { ArtifactHeaderProps, ViewerChrome } from "./header-parts"
import type { ArtifactKindName } from "./kind-icon"
import { LiveNotice } from "./live/header"
import { LiveArtifactProvider } from "./live/hooks"
import { useLiveView } from "./live/view"
import { useArtifactMessages } from "./messages"
import { ArtifactPageHeader, PageHeaderBar } from "./page-header"
import {
  type ArtifactVersion,
  useArtifactUpdates,
  useArtifactVersion,
  versionFileSource,
} from "./queries"
import { ArtifactReferencesProvider } from "./references/references"
import type { CanvasAddress } from "./renderers/canvas/address"
import { CanvasRenderer } from "./renderers/canvas/renderer"
import { DesignedDocumentRenderer, isDesignedDocument } from "./renderers/designed-document"
import { FileRenderer } from "./renderers/file"
import { ViewerLoading, ViewerLoadingProvider } from "./renderers/loading"
import { ViewerNotice } from "./renderers/notice"
import { PageRenderer } from "./renderers/page"
import { SheetRenderer } from "./renderers/sheet/sheet"
import { SlidesRenderer } from "./renderers/slides/slides"
import { VideoRenderer } from "./renderers/video/renderer"
import { PastBar, RestoredBar, useRestore } from "./restore"
import { ArtifactTabActions, FileTabActions } from "./tab-actions"
import type { ArtifactTarget, ViewerTarget } from "./target"
import { ArtifactViewProvider } from "./view-context"

/**
 * An artifact or a file. On a page of its own an artifact has its header over it; in the panel, its
 * actions, and a file's, go in the panel's row.
 */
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
            {chrome.tab ? <FileTabActions tab={chrome.tab} target={target} /> : null}
            <ViewerLoadingProvider kind="file">
              <FileRenderer source={target.source} />
            </ViewerLoadingProvider>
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
  const ref = target.version ?? detail?.artifact.latestVersion
  const versionQuery = useArtifactVersion(target.artifactId, ref ?? "latest", {
    enabled: ref !== undefined,
    // The latest version is read again as soon as the artifact is past what it was read at.
    ...(detail && ref === detail.artifact.latestVersion
      ? { revision: detail.artifact.revision }
      : {}),
    // What was open stays whole, its header and its bar too, until the version chosen is read.
    keepPrevious: true,
  })
  const switching = versionQuery.isPlaceholderData
  const opened = useRef(target.version)
  if (!switching) opened.current = target.version
  // Set while the reader looks at what the artifact was, to read or restore it, not to change it.
  const pastRef =
    detail && opened.current !== detail.artifact.latestVersion ? (opened.current ?? null) : null
  const past = pastRef !== null
  const showCurrent = () => onTargetChange({ type: "artifact", artifactId: target.artifactId })
  const restore = useRestore(detail, pastRef, showCurrent)
  const shown = editedVersion[0] ?? versionQuery.data
  // A read again that fails leaves what was read: only an artifact gone, or never read, is an error.
  const error =
    (detail && !isGone(artifactQuery.error) ? null : artifactQuery.error) ??
    (shown ? null : versionQuery.error)
  const edit = useArtifactEdit(target, detail, shown, onTargetChange, editedVersion)
  // The panel asks before it closes a tab whose draft would go with it.
  const { changed, leave } = edit
  const onDraft = chrome.tab?.onDraft
  useEffect(() => {
    if (!onDraft || !changed) return
    onDraft(leave)
    return () => onDraft(null)
  }, [onDraft, changed, leave])
  // A canvas's latest version, a document's and a video's, is held live: everyone's changes show
  // as they make them, and editing it changes it for everyone at once. A Markdown document is
  // typed into as it is shown, with no editing to start.
  const designed = !!shown && isDesignedDocument(shown)
  const markdown = detail?.artifact.kind === "document" && !!shown && !designed
  const liveKind = detail ? liveKindOf(detail.artifact.kind) : null
  const shownLive = !!detail && !!liveKind && !past
  const liveView = useLiveView(shownLive ? target.artifactId : null, liveKind ?? "canvas")

  const heldLive = !!liveView && !liveView.state.left
  const start = markdown && heldLive ? undefined : startEditing(edit, liveView)
  const connecting =
    heldLive && !start && !liveView.editing && !liveView.state.synced && edit.available

  // Opened to edit, it starts editing as Edit would, once the reader may: a live one once its
  // document holds it, never as a draft while its live view is still to come. Once only: Done
  // leaves editing for good, as on the artifact's page.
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
        {chrome.tab ? null : <PageHeaderBar chrome={chrome} />}
        {past && detail && !isGone(artifactQuery.error) && isGone(error) ? (
          <NotInHistory version={target.version} onReturn={showCurrent} />
        ) : (
          <LoadFailure error={error} />
        )}
      </>
    )
  }
  if (!detail || !shown) {
    return (
      <ViewerLoadingProvider kind={detail?.artifact.kind}>
        {chrome.tab ? null : <PageHeaderBar chrome={chrome} />}
        <ViewerLoading />
      </ViewerLoadingProvider>
    )
  }

  const version = shown
  const kind = detail.artifact.kind
  const showVersion = (next: ArtifactVersionRef) =>
    next === detail.artifact.latestVersion
      ? showCurrent()
      : onTargetChange({ type: "artifact", artifactId: target.artifactId, version: next })
  const header: ArtifactHeaderProps = {
    target,
    detail,
    version,
    past,
    chrome,
    edit,
    liveView,
    startEdit: start,
    connecting,
    onVersionChange: showVersion,
  }
  return (
    <ViewerLoadingProvider kind={kind}>
      {chrome.tab ? (
        <ArtifactTabActions tab={chrome.tab} {...header} />
      ) : (
        <ArtifactPageHeader {...header} />
      )}
      {past && !edit.editing ? (
        <PastBar
          key={pastRef}
          version={version}
          restore={restore}
          canRestore={detail.access !== "read"}
          onReturn={showCurrent}
        />
      ) : restore.restored ? (
        <RestoredBar restore={restore} />
      ) : null}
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
              past,
              revision: detail.artifact.revision,
              pageLinks: !chrome.tab?.withoutPageLink,
            }}
          >
            <div
              aria-busy={switching || undefined}
              className={cn(
                "flex min-h-0 min-w-0 flex-1 flex-col",
                // Only a slow read shows: most are done before it would.
                switching && "opacity-50 transition-opacity delay-300"
              )}
            >
              <ArtifactBody
                key={bodyKey(version, kind, target)}
                version={version}
                kind={kind}
                latestVersion={detail.artifact.latestVersion}
                part={target.part}
                open={target.open === true}
                onShown={({ part, open }) =>
                  onTargetChange({
                    type: "artifact",
                    artifactId: target.artifactId,
                    ...(target.version === undefined ? {} : { version: target.version }),
                    ...(part ? { part } : {}),
                    ...(open ? { open } : {}),
                  })
                }
              />
            </div>
          </ArtifactViewProvider>
        </LiveArtifactProvider>
      </EditSessionProvider>
      <DiscardDialog edit={edit} />
    </ViewerLoadingProvider>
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

/** A link to a restore point no longer kept, or to a version there never was. */
function NotInHistory({
  version,
  onReturn,
}: {
  readonly version: ArtifactVersionRef | undefined
  readonly onReturn: () => void
}) {
  const messages = useArtifactMessages().viewer
  return (
    <ViewerNotice
      icon={<History className="size-8 text-muted-foreground" aria-hidden="true" />}
      title={typeof version === "string" ? messages.pointNotKept : messages.versionNotFound}
      action={
        <Button size="sm" variant="outline" onClick={onReturn}>
          {messages.backToCurrent}
        </Button>
      }
    />
  )
}

/** Whether a read failed because the artifact is gone for the reader: deleted, or not shared. */
function isGone(error: unknown): boolean {
  return isSixbApiError(error) && (error.status === 404 || error.code === "not_shared")
}

/**
 * A renderer holds the reader's place in what it shows, so another artifact or version starts
 * afresh, and so does another part of a sheet or deck, which opens at its part. A document
 * scrolls to its part in place, and a canvas moves to it, naming in the address what is selected.
 */
function bodyKey(
  version: ArtifactVersion,
  kind: ArtifactKindName,
  { part = "" }: Pick<ArtifactTarget, "part">
): string {
  const at = `${version.artifactId}@${versionAddress(version).ref}`
  return kind === "document" || kind === "canvas" ? at : `${at}#${part}`
}

/** The kind's renderer for one version. */
function ArtifactBody({
  version,
  kind,
  latestVersion,
  part,
  open,
  onShown,
}: {
  readonly version: ArtifactVersion
  readonly kind: ArtifactKindName
  readonly latestVersion: number
  readonly part?: string
  /** Shows the board `part` names full screen. */
  readonly open: boolean
  /** Hears what the reader selects or opens on a canvas, for the address to name it. */
  readonly onShown: (shown: CanvasAddress) => void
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
      return (
        <CanvasRenderer
          version={version}
          {...(part ? { part } : {})}
          open={open}
          onShown={onShown}
        />
      )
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

/** How an artifact of a kind is edited live, if it is. */
function liveKindOf(kind: ArtifactKindName): "canvas" | "document" | "video" | null {
  return kind === "canvas" || kind === "document" || kind === "video" ? kind : null
}
