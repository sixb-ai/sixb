import { restoreArtifact } from "@sixb/client"
import { getArtifactVersionQueryKey } from "@sixb/client/hooks"
import type { ArtifactRestorePointRef, ArtifactVersionRef } from "@sixb/core/artifacts"
import { Button } from "@sixb/ui/components"
import { cn } from "@sixb/ui/lib/utils"
import { useQueryClient } from "@tanstack/react-query"
import { LoaderCircle } from "lucide-react"
import { type ReactNode, useEffect, useRef, useState } from "react"
import { useCurrentUser } from "../session"
import { versionAddress } from "./file-source"
import { useArtifactMessages } from "./messages"
import { movedTo } from "./publish-edit"
import { type ArtifactDetail, type ArtifactVersion, artifactChanged, holdsQueries } from "./queries"
import { useWhen } from "./use-when"
import { useVersionName } from "./version-history"

/** How long a restore offers its undo; its restore point stays in the history after. */
const UNDO_MS = 10_000

/** A restore refused because the artifact changed since the reader saw it, or that failed. */
type Refused = "moved" | "failed"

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
 * Restoring what the viewer shows. It goes from the artifact as the reader last saw it: what
 * someone else, or the Agent, changed while they looked at the past is never replaced unseen.
 */
export function useRestore(
  detail: ArtifactDetail | undefined,
  past: boolean,
  showCurrent: () => void
): ArtifactRestore {
  const queries = useQueryClient()
  const user = useCurrentUser()
  const [working, setWorking] = useState(false)
  const [refused, setRefused] = useState<Refused | null>(null)
  const [restored, setRestored] = useState<Restored | null>(null)

  // The revision the reader saw last: the current one, until they open the past. What they typed
  // right before that is saved a moment later, and is theirs.
  const seen = useRef<number | null>(null)
  const artifact = detail?.artifact
  const latest = detail?.versions.find((entry) => entry.version === artifact?.latestVersion)
  const own = latest?.author.type === "user" && latest.author.id === user?.id && !latest.origin
  if (artifact && (!past || own || seen.current === null)) seen.current = artifact.revision

  // Leaving the past, or opening it, starts over. A restore leaves it itself, a moment after it is
  // done, and keeps its undo.
  useEffect(() => {
    setRefused(null)
    if (past) setRestored(null)
  }, [past])
  useEffect(() => {
    if (!restored) return
    const timer = window.setTimeout(() => {
      setRestored(null)
      setRefused(null)
    }, UNDO_MS)
    return () => window.clearTimeout(timer)
  }, [restored])

  /** Resolves with the artifact's revision once restored, or null when it was refused. */
  const put = async (from: ArtifactVersionRef, baseRevision: number): Promise<number | null> => {
    if (!artifact) return null
    const artifactId = artifact.id
    setWorking(true)
    setRefused(null)
    try {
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
      return version.revision
    } catch (error) {
      const moved = movedTo(error)
      // Told of the change, the reader may restore over it.
      if (moved) seen.current = moved.revision
      else console.warn("[SixbApp] Could not restore the artifact:", error)
      setRefused(moved ? "moved" : "failed")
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
      const base = seen.current
      if (base === null) return
      const revision = await put(from, base)
      if (revision === null) return
      setRestored({ replaced: `r${base}`, revision })
      showCurrent()
    },
    undo: async () => {
      if (!restored) return
      const revision = await put(restored.replaced, restored.revision)
      if (revision !== null) setRestored(null)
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
  const at = version.restorePoint?.createdAt ?? version.frozenAt ?? version.updatedAt
  const facts = [when(at), ...(holdsQueries(version) ? [messages.versions.todaysData] : [])]

  return (
    <Bar
      title={name(version)}
      detail={
        refused === "moved"
          ? messages.versions.restoreMoved
          : refused
            ? messages.versions.restoreFailed
            : facts.join(" · ")
      }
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
      {canRestore ? (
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
  return (
    <Bar
      title={messages.restored}
      detail={
        refused === "moved" ? messages.undoMoved : refused ? messages.restoreFailed : undefined
      }
      refused={refused !== null}
    >
      {refused === "moved" ? null : (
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
  return (
    <div
      data-artifact-past=""
      className="flex min-h-[38px] shrink-0 items-center gap-2 border-b border-border/60 bg-muted/40 py-1 pr-2 pl-4 text-[13px]"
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
