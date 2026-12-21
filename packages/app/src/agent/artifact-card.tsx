import {
  getArtifactOptions,
  getArtifactRestorePointOptions,
  listArtifactRestorePointsOptions,
} from "@sixb/client/hooks"
import { useQuery } from "@tanstack/react-query"
import { versionChanges, versionGlance } from "../artifacts/card-details"
import { ArtifactThumbnail } from "../artifacts/card-thumbnail"
import { useArtifactMessages } from "../artifacts/messages"
import { useArtifactVersion } from "../artifacts/queries"
import { artifactHref } from "../pages/routes"
import { useArtifactPanel } from "./artifact-panel"
import { ThumbnailRow, ThumbnailRows } from "./components/thumbnail-rows"
import { useAgentMessages } from "./i18n"
import type { PublishedArtifact, TurnArtifact } from "./publish-artifact/interpret"

/**
 * What one response published, on the answer's reading path: one list, a row for each artifact it
 * created or revised. `runId` is the response's run, whose restore points say what it changed.
 */
export function ArtifactCards({
  artifacts,
  runId,
}: {
  readonly artifacts: readonly TurnArtifact[]
  readonly runId: string | null
}) {
  const messages = useAgentMessages().artifacts
  if (artifacts.length === 0) return null
  return (
    <ThumbnailRows label={messages.cards}>
      {artifacts.map((artifact) =>
        artifact.created ? (
          <CreatedArtifact key={artifact.artifactId} artifact={artifact} />
        ) : (
          <RevisedArtifact key={artifact.artifactId} artifact={artifact} runId={runId} />
        )
      )}
    </ThumbnailRows>
  )
}

/** A new artifact, and how much of it there is. */
function CreatedArtifact({ artifact }: { readonly artifact: PublishedArtifact }) {
  const messages = useArtifactMessages()
  const version = useVersion(artifact.artifactId, artifact.version)
  return (
    <ArtifactRow
      artifact={artifact}
      detail={version.data ? versionGlance(version.data, messages) : messages.kinds[artifact.kind]}
    />
  )
}

/**
 * An artifact this response revised, and what it changed: its structure before the response, as
 * its restore point keeps it, against its structure after. A response from before restore points
 * published a version, compared with the one before it.
 */
function RevisedArtifact({
  artifact,
  runId,
}: {
  readonly artifact: PublishedArtifact
  readonly runId: string | null
}) {
  const artifactMessages = useArtifactMessages()
  const messages = useAgentMessages().artifacts
  const change = useTurnChange(artifact, runId)
  const changes =
    change.before && change.after
      ? versionChanges(change.before, change.after, artifactMessages).slice(0, 2)
      : []
  const parts =
    artifact.open === undefined
      ? [artifactMessages.viewer.versionLabel(artifact.version), ...changes]
      : changes
  return (
    <ArtifactRow
      artifact={artifact}
      detail={parts.length > 0 ? parts.join(" · ") : messages.changed}
    />
  )
}

/**
 * An artifact's row, which opens it beside the conversation, or goes back to it when it is open
 * already. Outside a conversation it links to the artifact's page.
 */
function ArtifactRow({
  artifact,
  detail,
}: {
  readonly artifact: PublishedArtifact
  readonly detail: string
}) {
  const panel = useArtifactPanel()
  const messages = useAgentMessages().artifacts
  const selected = useIsOpen(artifact)
  const { artifactId, version, kind, title } = artifact
  const { data, isLoading } = useVersion(artifactId, version)
  return (
    <ThumbnailRow
      thumbnail={<ArtifactThumbnail kind={kind} version={data} loading={isLoading} />}
      title={title}
      detail={detail}
      label={messages.open(title)}
      action={
        panel
          ? { onOpen: () => panel.open({ type: "artifact", artifactId, version }), selected }
          : { href: artifactHref(artifactId, { version }) }
      }
    />
  )
}

/** A version of an artifact, read again while it is open and changes. */
function useVersion(artifactId: string, version: number) {
  return useArtifactVersion(artifactId, version, { enabled: version >= 1 })
}

type Outlined = Parameters<typeof versionChanges>[0]

/**
 * What a response changed in an artifact: `before`, the restore point taken before its first
 * write, and `after`, the next one taken, before the turn that followed, else the version as it
 * is now. A response from before restore points published a version: the one before it is
 * `before`. Either is undefined until read, or when the restore point is gone, as the oldest are,
 * or the reader may not list them.
 */
function useTurnChange(
  artifact: PublishedArtifact,
  runId: string | null
): { readonly before?: Outlined; readonly after?: Outlined } {
  const { artifactId } = artifact
  const legacy = artifact.open === undefined

  const points = useQuery({
    ...listArtifactRestorePointsOptions({ path: { artifactId } }),
    enabled: !legacy && runId !== null,
    retry: false,
  })
  const list = points.data?.restorePoints ?? []
  // Newest first: the one after the turn's is the one before it in the list.
  const index = list.findIndex((point) => point.reason === "turn" && point.turnRunId === runId)
  const turn = index >= 0 ? list[index] : undefined
  const next = index > 0 ? list[index - 1] : undefined

  const before = useRestorePoint(artifactId, turn?.revision)
  const afterPoint = useRestorePoint(artifactId, next?.revision)
  const current = useVersion(artifactId, legacy || turn ? artifact.version : 0)
  const previous = useVersion(artifactId, legacy ? artifact.version - 1 : 0)

  if (legacy) return { before: previous.data, after: current.data }
  return { before: before.data, after: next ? afterPoint.data : current.data }
}

/** A restore point's content, which never changes; nothing when `revision` is undefined. */
function useRestorePoint(artifactId: string, revision: number | undefined) {
  return useQuery({
    ...getArtifactRestorePointOptions({ path: { artifactId, revision: String(revision ?? 0) } }),
    enabled: revision !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  })
}

/**
 * Whether the panel shows this row's version: a row for an earlier version of the same artifact
 * is not the one open. The panel shows the latest version when it names none, and the viewer has
 * already read which that is.
 */
function useIsOpen(artifact: PublishedArtifact): boolean {
  const target = useArtifactPanel()?.openTarget
  const sameArtifact = target?.type === "artifact" && target.artifactId === artifact.artifactId
  const pinned = sameArtifact ? target.version : undefined
  const { data } = useQuery({
    ...getArtifactOptions({ path: { artifactId: artifact.artifactId } }),
    enabled: sameArtifact && pinned === undefined,
    retry: false,
  })
  if (!sameArtifact) return false
  return (pinned ?? data?.artifact.latestVersion) === artifact.version
}
