import { isMobileViewport } from "@sixb/ui/hooks"
import { useQueryClient } from "@tanstack/react-query"
import { useEffect, useRef } from "react"
import { artifactChanged } from "../../artifacts/queries"
import { useArtifactPanel } from "../artifact-panel"
import type { NormalizedPart } from "../parts"
import { turnArtifacts, updatedArtifactId } from "./interpret"

/** Runs whose first publish the panel already took, so a later one waits in a tab. */
const openedRuns = new Set<string>()

/** Writes the panel already heard of, by run, so a remount does not mark them as new again. */
const announcedWrites = new Set<string>()

/**
 * Follows what a live turn publishes: each write, by its revision, refreshes the artifact and every
 * list of artifacts. The turn's first publish opens the panel on it when nothing is on show there,
 * at its latest version so the turn's later writes show in place; what the reader is reading stays
 * where it is, and the write waits in a tab, marked. It opens only beside the conversation or over
 * the app: a dialog would take the reader's focus, and the composer's, while the Agent is still
 * working, so there the artifact's row waits to be opened.
 */
export function useLivePublishes(live: {
  readonly runId: string | null
  readonly parts: readonly NormalizedPart[]
}): void {
  const panel = useArtifactPanel()
  const queryClient = useQueryClient()
  const seen = useRef(new Set<string>())

  useEffect(() => {
    const published = turnArtifacts(live.parts)
    const reading = panel?.openKey != null
    for (const artifact of published) {
      // An open version keeps its number as the turn writes it: each write is its revision.
      const key = `${artifact.artifactId}@${artifact.version}r${artifact.revision ?? ""}`
      if (!seen.current.has(key)) {
        seen.current.add(key)
        artifactChanged(queryClient, artifact.artifactId)
      }

      const write = `${live.runId}:${key}`
      if (!panel || !live.runId || announcedWrites.has(write)) continue
      announcedWrites.add(write)
      const target = { type: "artifact", artifactId: artifact.artifactId } as const
      // On a phone's first render the panel has not learned the width yet, so the width is asked.
      const opens = panel.presentation !== "dialog" && !isMobileViewport()
      if (opens && !reading && !openedRuns.has(live.runId)) panel.open(target)
      else panel.announce(target)
      openedRuns.add(live.runId)
    }
  }, [live.parts, live.runId, panel, queryClient])

  // The artifacts it is writing now, whose tabs say so.
  const setWriting = panel?.setWriting
  const writing = writingNow(live.parts).join(" ")
  useEffect(() => {
    setWriting?.(new Set(writing ? writing.split(" ") : []))
    return () => setWriting?.(new Set())
  }, [setWriting, writing])
}

/** The ids of the artifacts a turn's calls are writing, their result still to come. */
function writingNow(parts: readonly NormalizedPart[]): string[] {
  return parts.flatMap((part) => {
    if (part.kind !== "tool" || part.tool.state !== "input-available") return []
    return updatedArtifactId(part.tool) ?? []
  })
}
