import type { ListArtifactsResponse } from "@sixb/client"
import { listArtifactsOptions } from "@sixb/client/hooks"
import { DropdownMenuItem, DropdownMenuSeparator } from "@sixb/ui/components"
import { useQuery } from "@tanstack/react-query"
import { ArrowUpRight, Check, Layers } from "lucide-react"
import { Link } from "react-router-dom"
import { ArtifactKindIcon } from "../../artifacts/kind-icon"
import { useArtifactMessages } from "../../artifacts/messages"
import { useArtifactVersion } from "../../artifacts/queries"
import type { ArtifactTarget } from "../../artifacts/target"
import { ARTIFACTS_HREF } from "../../pages/routes"
import { useAgentMessages } from "../i18n"

export type ArtifactSummary = ListArtifactsResponse["artifacts"][number]

/** The artifacts the Agent published in a conversation, for everyone who reads it. */
export function useThreadArtifacts(threadId: string | undefined): readonly ArtifactSummary[] {
  const { data } = useQuery({
    ...listArtifactsOptions({ query: { thread: threadId ?? "" } }),
    enabled: threadId !== undefined,
    retry: false,
  })
  return data?.artifacts ?? []
}

/**
 * An artifact's kind, and its latest version once someone created it: the current version changes
 * in place, and has no number to give yet.
 */
function ArtifactDetail({ artifact }: { readonly artifact: ArtifactSummary }) {
  const messages = useArtifactMessages()
  const { data } = useArtifactVersion(artifact.id, artifact.latestVersion, {
    revision: artifact.revision,
  })
  return (
    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
      {messages.kinds[artifact.kind]}
      {data?.frozen ? ` · ${messages.viewer.version(artifact.latestVersion)}` : null}
    </span>
  )
}

/**
 * A conversation's artifacts as entries of a menu, those open already checked, then the way to
 * every artifact in the gallery.
 */
export function ThreadArtifactItems({
  artifacts,
  onOpen,
  withGallery,
  openIds,
}: {
  readonly artifacts: readonly ArtifactSummary[]
  readonly onOpen: (target: ArtifactTarget) => void
  readonly withGallery: boolean
  /** The artifacts open in the panel, by id. */
  readonly openIds?: ReadonlySet<string>
}) {
  const messages = useAgentMessages().artifacts
  return (
    <>
      {artifacts.map((artifact) => (
        <DropdownMenuItem
          key={artifact.id}
          onSelect={() => onOpen({ type: "artifact", artifactId: artifact.id })}
          className="gap-2.5"
        >
          <ArtifactKindIcon kind={artifact.kind} className="size-4 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{artifact.title}</span>
          {openIds?.has(artifact.id) ? (
            <Check className="size-4 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ArtifactDetail artifact={artifact} />
          )}
        </DropdownMenuItem>
      ))}
      {withGallery ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild className="gap-2.5 text-muted-foreground">
            <Link to={ARTIFACTS_HREF}>
              <Layers className="size-4" />
              <span className="flex-1">{messages.all}</span>
              <ArrowUpRight className="size-3.5" />
            </Link>
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  )
}
