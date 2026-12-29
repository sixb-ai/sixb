import { isSixbApiError, restoreArtifact } from "@sixb/client"
import { getArtifactVersionQueryKey } from "@sixb/client/hooks"
import type { ArtifactRestorePointRef, ArtifactVersionRef } from "@sixb/core/artifacts"
import { Button } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useQueryClient } from "@tanstack/react-query"
import { LoaderCircle } from "lucide-react"
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react"
import { versionAddress } from "./file-source"
import { useLiveHub } from "./live/hooks"
import { useArtifactMessages } from "./messages"
import { movedTo } from "./publish-edit"
import { type ArtifactDetail, type ArtifactVersion, artifactChanged, holdsQueries } from "./queries"
import { useWhen } from "./use-when"
import { useVersionName } from "./version-history"

/** How long a restore offers its undo; its restore point stays in the history after. */
const UNDO_MS = 10_000

/**
 * Why a restore did not go through: the artifact changed since the reader saw it, its restore point
 * is no longer kept, or it failed.
 */
type Refused = "moved" | "gone" | "failed"

/** What a restore replaced, to put back while nothing else changed. */
interface Restored {
  readonly replaced: ArtifactRestorePointRef
  /** The artifact's revision once restored. */
  readonly revision: number
}

export interface ArtifactRestore {
  readonly working: boolean
  readonly refused: Refused | null
  /** Just restored, while its undo is offered. */
  readonly restored: Restored | null
  /** Makes a version or a restore point the current content, and shows it. */
  readonly restore: (from: ArtifactVersionRef) => Promise<void>
  readonly undo: () => Promise<void>
}

/**
 * Restoring what the viewer shows, `shown` while that is the past. It goes from the artifact as the
 * reader last saw it: what someone else, or the Agent, changed while they looked at the past is
 * never replaced unseen.
 */
export function useRestore(
  detail: ArtifactDetail | undefined,
  shown: ArtifactVersionRef | null,
  showCurrent: () => void
): ArtifactRestore {
  const queries = useQueryClient()
  const hub = useLiveHub()
  const [working, setWorking] = useState(false)
  const [refused, setRefused] = useState<Refused | null>(null)
  const [restored, setRestored] = useState<Restored | null>(null)

  // The revision the reader saw last: the current one, until they open the past.
  const past = shown !== null
  const artifact = detail?.artifact
  const artifactId = artifact?.id
  const seen = useRef(0)
  if (artifact && (!past || seen.current === 0)) seen.current = artifact.revision

  // What they typed right before that is still being saved, and is theirs: a restore waits for it,
  // and replaces it, rather than have it land in what was restored.
  const typed = useRef<Promise<void>>(Promise.resolve())
  const readTyped = useCallback(async () => {
    const revision = artifactId ? await hub.saved(artifactId) : null
    if (revision !== null) seen.current = Math.max(seen.current, revision)
  }, [hub, artifactId])
  useEffect(() => {
    if (!past) return
    typed.current = readTyped()
    // Tried again by the restore, which says so when it fails.
    typed.current.catch(() => {})
  }, [past, readTyped])

  // Leaving the past, or opening another part of it, starts over. A restore leaves it itself, a
  // moment after it is done, and keeps its undo.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a refusal is of what was shown.
  useEffect(() => setRefused(null), [shown])
  useEffect(() => {
    if (past) setRestored(null)
  }, [past])
  // While an undo is at work, the bar stays to say how it went.
  useEffect(() => {
    if (!restored || working) return
    const timer = window.setTimeout(() => {
      setRestored(null)
      setRefused(null)
    }, UNDO_MS)
    return () => window.clearTimeout(timer)
  }, [restored, working])

  /** Resolves with what it replaced once restored, or null when it was refused. */
  const put = async (
    from: ArtifactVersionRef,
    base: () => Promise<number>
  ): Promise<Restored | null> => {
    if (!artifactId) return null
    setWorking(true)
    setRefused(null)
    try {
      const baseRevision = await base()
      const { data } = await restoreArtifact({
        path: { artifactId, version: String(from) },
        body: { baseRevision },
        throwOnError: true,
      })
      // The current content is what was restored: it shows at once, not what it replaced.
      const { version } = data
      queries.setQueryData(
        getArtifactVersionQueryKey({ path: { artifactId, version: String(version.version) } }),
        version
      )
      await artifactChanged(queries, artifactId)
      return { replaced: `r${baseRevision}`, revision: version.revision }
    } catch (error) {
      const moved = movedTo(error)
      // Told of the change, the reader may restore over it.
      if (moved) seen.current = moved.revision
      else console.warn("[SixbApp] Could not restore the artifact:", error)
      const gone = isSixbApiError(error) && error.code === "restore_point_not_found"
      setRefused(moved ? "moved" : gone ? "gone" : "failed")
      void artifactChanged(queries, artifactId)
      return null
    } finally {
      setWorking(false)
    }
  }

  return {
    working,
    refused,
    restored,
    restore: async (from) => {
      const done = await put(from, async () => {
        typed.current = typed.current.catch(readTyped)
        await typed.current
        return seen.current
      })
      if (!done) return
      setRestored(done)
      showCurrent()
    },
    undo: async () => {
      if (!restored || !artifactId) return
      const done = await put(restored.replaced, async () => {
        // What was typed since is a change as any other: once saved, it stops the undo.
        await hub.saved(artifactId)
        return restored.revision
      })
      if (done) setRestored(null)
    },
  }
}

/**
 * Over the artifact while the reader looks at its past: what they see, the way back to the current
 * content, and for whoever may change the artifact, *Restore*. The same in the panel and on the
 * artifact's page.
 */
export function PastBar({
  version,
  restore,
  canRestore,
  onReturn,
}: {
  readonly version: ArtifactVersion
  readonly restore: ArtifactRestore
  readonly canRestore: boolean
  readonly onReturn: () => void
}) {
  const messages = useArtifactMessages()
  const when = useWhen()
  const name = useVersionName()
  const { working, refused } = restore
  const refusal = useRefusal(messages.versions.restoreMoved)
  const at = version.restorePoint?.createdAt ?? version.frozenAt ?? version.updatedAt
  const facts = [when(at), ...(holdsQueries(version) ? [messages.versions.todaysData] : [])]

  return (
    <Bar
      title={name(version)}
      detail={refused ? refusal(refused) : facts.join(" · ")}
      refused={refused !== null}
    >
      <Button
        size="sm"
        variant="ghost"
        className="h-7 text-[13px] text-muted-foreground hover:text-foreground"
        onClick={onReturn}
        disabled={working}
      >
        {messages.viewer.backToCurrent}
      </Button>
      {canRestore && refused !== "gone" ? (
        <Button
          size="sm"
          className="h-7 text-[13px]"
          onClick={() => void restore.restore(versionAddress(version).ref)}
          disabled={working}
        >
          {working ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
          {messages.versions.restore}
        </Button>
      ) : null}
    </Bar>
  )
}

/** Over the current content for a moment after a restore: its undo. */
export function RestoredBar({ restore }: { readonly restore: ArtifactRestore }) {
  const messages = useArtifactMessages().versions
  const { working, refused } = restore
  const refusal = useRefusal(messages.undoMoved)
  return (
    <Bar
      title={messages.restored}
      detail={refused ? refusal(refused) : undefined}
      refused={refused !== null}
    >
      {refused === "moved" || refused === "gone" ? null : (
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-[13px]"
          onClick={() => void restore.undo()}
          disabled={working}
        >
          {working ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
          {messages.undo}
        </Button>
      )}
    </Bar>
  )
}

/** Why a restore, or its undo, did not go through, in words: `moved` is each one's own. */
function useRefusal(moved: string): (refused: Refused) => string {
  const { viewer, versions } = useArtifactMessages()
  return (refused) =>
    refused === "moved" ? moved : refused === "gone" ? viewer.pointNotKept : versions.restoreFailed
}

function Bar({
  title,
  detail,
  refused,
  children,
}: {
  readonly title: string
  readonly detail: string | undefined
  readonly refused: boolean
  readonly children: ReactNode
}) {
  // What the reader pressed to get here may be gone, as More and Restore are: a keyboard goes on
  // from the bar, not from the top of the page.
  const bar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (document.activeElement === document.body) bar.current?.focus({ preventScroll: true })
  }, [])
  return (
    <div
      ref={bar}
      tabIndex={-1}
      data-artifact-past=""
      className="flex min-h-[38px] shrink-0 items-center gap-2 border-b border-border/60 bg-muted/40 py-1 pr-2 pl-4 text-[13px] outline-none"
    >
      <p role="status" className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
        <span className="font-medium text-foreground tabular-nums">{title}</span>
        {detail ? (
          <span
            className={cn("tabular-nums", refused ? "text-destructive" : "text-muted-foreground")}
          >
            {detail}
          </span>
        ) : null}
      </p>
      <div className="flex shrink-0 items-center gap-1">{children}</div>
    </div>
  )
}
