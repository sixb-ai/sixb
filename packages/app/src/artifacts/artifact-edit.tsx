import { isSixbApiError } from "@sixb/client"
import { getArtifactQueryKey } from "@sixb/client/hooks"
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
} from "@sixb/ui/components"
import { useQueryClient } from "@tanstack/react-query"
import { Check, TriangleAlert } from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useCurrentUser } from "../session"
import { type ArtifactDraft, saveDraft } from "./edit-session"
import { versionAddress } from "./file-source"
import type { ArtifactKindName } from "./kind-icon"
import type { LiveView } from "./live/view"
import { useArtifactMessages } from "./messages"
import { useArtifactPeople } from "./people"
import { type ArtifactMoved, ArtifactMovedError } from "./publish-edit"
import type { ArtifactDetail, ArtifactVersion } from "./queries"
import type { ArtifactTarget, ViewerTarget } from "./target"
import { useShownKeydown } from "./view-context"

// Editing an artifact as a draft the reader saves, and what the viewer says of it: a save that did
// not go through, one everyone in the conversation now sees, and a draft about to be dropped.

/** The kinds a reader edits in place; the rest are the Agent's to change. */
const EDITABLE_KINDS: ReadonlySet<ArtifactKindName> = new Set(["sheet", "canvas"])

type SaveState =
  | { readonly state: "idle" | "saving" }
  /** `refused`: why publishing refused the draft, in its words, when it did. */
  | { readonly state: "failed"; readonly refused?: string }
  | { readonly state: "moved"; readonly latest: ArtifactMoved }

/** Editing the version shown: whether it can be, the draft, and saving it as the latest. */
export interface ArtifactEdit {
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
  /** Drops the draft and goes on, asking first when it has changes. */
  readonly leave: (then: () => void) => void
}

export function useArtifactEdit(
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
    versionAddress(version).ref === artifact.latestVersion &&
    !live &&
    canPublish
  const changed = editing && !!draft?.changed

  // A change made while the reader edits is announced at once, as a save would meet it: with the
  // same choices, and the header's Save saving over it.
  const arrived =
    edited && artifact && artifact.revision > edited.revision
      ? detail?.versions.find((entry) => entry.version === artifact.latestVersion)
      : undefined
  const saving = useMemo(
    (): SaveState =>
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
        : state,
    [arrived, artifact, state]
  )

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
        void queries.invalidateQueries({ queryKey: [{ _id: "listArtifacts" }] })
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

  // ⌘S saves, as an editor's does, the draft on show; leaving the page with changes asks first.
  useShownKeydown(
    editing
      ? (event) => {
          if (
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            event.key.toLowerCase() === "s"
          ) {
            event.preventDefault()
            void save()
          }
        }
      : null
  )
  useEffect(() => {
    if (!changed) return
    const onLeave = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener("beforeunload", onLeave)
    return () => window.removeEventListener("beforeunload", onLeave)
  }, [changed])

  const leave = useCallback(
    (then: () => void) => {
      const go = () => {
        stop()
        then()
      }
      if (changed) setConfirming(() => go)
      else go()
    },
    [changed, stop]
  )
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
    discard: () => leave(() => {}),
    openLatest: () => {
      stop()
      void queries.invalidateQueries({
        queryKey: getArtifactQueryKey({ path: { artifactId: target.artifactId } }),
      })
      onTargetChange({ type: "artifact", artifactId: target.artifactId })
    },
    confirming,
    confirm: setConfirming,
    leave,
  }
}

/** Why publishing refused a save, in its words: a draft its rules don't take. */
function publishRefusal(error: unknown): string | undefined {
  if (!isSixbApiError(error) || error.code !== "invalid_artifact") return undefined
  const said = (error.body as { error?: unknown } | null)?.error
  return typeof said === "string" ? said.replace(/^\[Sixb\] /, "") : undefined
}

/** Under the header, when a save didn't go through: why, and what the reader can do. */
export function EditNotice({ edit }: { readonly edit: ArtifactEdit }) {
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
export function SavedSharedNotice() {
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
export function DiscardDialog({ edit }: { readonly edit: ArtifactEdit }) {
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
 * What starts editing from within the artifact: the header's Edit, live or as a draft, while the
 * reader may change it and is not editing it already.
 */
export function startEditing(
  edit: ArtifactEdit,
  liveView: LiveView | null
): (() => void) | undefined {
  if (edit.editing || liveView?.editing) return undefined
  if (liveView && !liveView.state.left) return liveView.editable ? liveView.start : undefined
  return edit.available ? edit.start : undefined
}
