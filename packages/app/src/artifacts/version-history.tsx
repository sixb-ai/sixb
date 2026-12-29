import { freezeArtifactVersion, type ListArtifactRestorePointsResponse } from "@sixb/client"
import { listArtifactRestorePointsOptions } from "@sixb/client/hooks"
import {
  type ArtifactVersionRef,
  artifactVersionRef,
  parseArtifactVersionRef,
} from "@sixb/core/artifacts"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sixb/ui/components"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronDown, Milestone } from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { useCurrentUser } from "../session"
import { MenuAction } from "./header-parts"
import { HeaderStatus } from "./header-status"
import { useArtifactMessages } from "./messages"
import { type ArtifactAuthor, useArtifactPeople } from "./people"
import { PersonAvatar } from "./person-avatar"
import { movedTo } from "./publish-edit"
import { type ArtifactDetail, type ArtifactVersion, artifactChanged } from "./queries"
import { useWhen } from "./use-when"

// An artifact's history: the current content, what it held before each turn, restore and stretch
// of edits, and the versions someone created. Choosing one opens it in the viewer, in place.

type VersionEntry = ArtifactDetail["versions"][number]
type RestorePoint = ListArtifactRestorePointsResponse["restorePoints"][number]

/** What the reader looks at, in words: "Current", "Version 2", or "Before the agent's turn". */
export function useVersionName(): (version: ArtifactVersion) => string {
  const messages = useArtifactMessages()
  return (version) =>
    version.restorePoint
      ? messages.versions.restorePoint(version.restorePoint.reason)
      : version.frozen
        ? messages.viewer.versionLabel(version.version)
        : messages.versions.current
}

/**
 * What is shown, as a pill beside the title: "Current" while it is the open version, which changes
 * in place, else its number, or a restore point's time. It opens the history. The past carries a
 * dot, so the reader knows there is something newer.
 */
export function HistoryMenu({
  detail,
  version,
  past,
  onVersionChange,
}: {
  readonly detail: ArtifactDetail
  readonly version: ArtifactVersion
  readonly past: boolean
  readonly onVersionChange: (version: ArtifactVersionRef) => void
}) {
  const messages = useArtifactMessages()
  const when = useWhen()
  const name = useVersionName()
  const [open, setOpen] = useState(false)
  const history = useArtifactHistory(detail, open)

  const label = version.restorePoint
    ? when(version.restorePoint.createdAt)
    : version.frozen
      ? messages.viewer.version(version.version)
      : messages.versions.current

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger
          aria-label={`${name(version)} · ${messages.viewer.history}`}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full border border-border/80 bg-card pr-1.5 pl-2 text-xs font-medium text-muted-foreground tabular-nums shadow-[0_1px_1px_rgb(0_0_0/0.03)] outline-none transition-colors hover:border-border hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:border-border data-[state=open]:text-foreground"
        >
          {past ? <span className="size-1.5 rounded-full bg-warning" aria-hidden="true" /> : null}
          {label}
          <ChevronDown className="size-3 opacity-70" aria-hidden="true" />
        </DropdownMenuTrigger>

        <DropdownMenuContent
          align="start"
          sideOffset={6}
          className="max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] w-[min(18rem,calc(100vw-2rem))] p-1.5"
        >
          <DropdownMenuLabel className="px-2 pt-1 pb-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
            {messages.viewer.history}
          </DropdownMenuLabel>
          <HistoryEntries
            detail={detail}
            version={version}
            history={history}
            onVersionChange={onVersionChange}
          />
        </DropdownMenuContent>
      </DropdownMenu>

      {/* Beside the pill on a wide header; on a narrow one, a line under it, over the artifact. */}
      <HistoryStatus
        history={history}
        className="@md:static @md:z-auto @md:shrink-0 @md:border-0 @md:bg-transparent @md:p-0 @md:text-xs"
      />
    </>
  )
}

export type ArtifactHistory = ReturnType<typeof useArtifactHistory>

/**
 * What a menu of the history shows beside the versions the artifact came with: its restore points,
 * read while the menu is `open` for whoever may change the artifact, and creating a version.
 */
export function useArtifactHistory(detail: ArtifactDetail, open: boolean) {
  const messages = useArtifactMessages().versions
  const queries = useQueryClient()
  const { artifact, access } = detail
  const canChange = access === "owner" || access === "update"
  const [status, setStatus] = useState<{ readonly text: string; readonly failed: boolean } | null>(
    null
  )

  // A confirmation says its piece and goes; a failure stays until the next try.
  useEffect(() => {
    if (!status || status.failed) return
    const timer = window.setTimeout(() => setStatus(null), 4_000)
    return () => window.clearTimeout(timer)
  }, [status])

  const points = useQuery({
    ...listArtifactRestorePointsOptions({ path: { artifactId: artifact.id } }),
    enabled: open && canChange,
    retry: false,
  })

  const create = async () => {
    try {
      const { data } = await freezeArtifactVersion({
        path: { artifactId: artifact.id },
        body: { baseRevision: artifact.revision },
        throwOnError: true,
      })
      setStatus({ text: messages.createdStatus(data.version.version), failed: false })
    } catch (error) {
      // What changed since is read again: the menu then shows what there is to create.
      if (!movedTo(error)) console.warn("[SixbApp] Could not create a version:", error)
      setStatus({ text: messages.createFailed, failed: true })
    }
    void artifactChanged(queries, artifact.id)
  }

  return {
    canChange,
    points: points.data?.restorePoints ?? [],
    state: points.isLoading ? "loading" : points.isError && !points.data ? "failed" : "read",
    create,
    status,
  } as const
}

/** The history, newest first, then *Create version* for whoever may change the artifact. */
export function HistoryEntries({
  detail,
  version,
  history,
  onVersionChange,
}: {
  readonly detail: ArtifactDetail
  readonly version: ArtifactVersion
  readonly history: ArtifactHistory
  readonly onVersionChange: (version: ArtifactVersionRef) => void
}) {
  const messages = useArtifactMessages().versions
  const { latestVersion } = detail.artifact
  const latest = detail.versions.find((entry) => entry.version === latestVersion)

  // A point of a version someone created holds what that version holds: the version says it.
  const entries = [
    ...detail.versions.map((entry) => ({
      ref: entry.version as ArtifactVersionRef,
      revision: entry.revision,
      line: <VersionLine entry={entry} latest={entry === latest} />,
    })),
    ...history.points
      .filter((point) => !point.frozen)
      .map((point) => ({
        ref: `r${point.revision}` as ArtifactVersionRef,
        revision: point.revision,
        line: <RestorePointLine point={point} />,
      })),
  ].sort((left, right) => right.revision - left.revision)
  // Restore points land between the versions, so those wait for them, in their places at once.
  const shown =
    history.state === "loading" ? entries.filter((entry) => entry.ref === latestVersion) : entries

  return (
    <>
      <DropdownMenuRadioGroup
        value={String(artifactVersionRef(version))}
        onValueChange={(value) => {
          const ref = parseArtifactVersionRef(value)
          if (ref !== null) onVersionChange(ref)
        }}
      >
        {shown.map((entry) => (
          <DropdownMenuRadioItem
            key={entry.ref}
            value={String(entry.ref)}
            className="rounded-md py-1.5"
          >
            {entry.line}
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>

      {history.state === "read" ? null : (
        <DropdownMenuItem disabled className="rounded-md px-2 py-1.5 text-[13px]">
          {history.state === "loading" ? messages.historyLoading : messages.historyFailed}
        </DropdownMenuItem>
      )}

      {history.canChange ? (
        // In view however long the history is.
        <div className="sticky -bottom-1.5 -mb-1.5 bg-popover pb-1.5">
          <DropdownMenuSeparator className="mt-0 mb-1" />
          <MenuAction
            icon={Milestone}
            title={messages.create}
            detail={
              latest?.frozen
                ? messages.unchanged(latest.version)
                : messages.createDetail(latestVersion)
            }
            disabled={!latest || latest.frozen}
            onSelect={() => void history.create()}
          />
        </div>
      ) : null}
    </>
  )
}

/** What creating a version came to, as a line under the header. */
export function HistoryStatus({
  history: { status },
  className,
}: {
  readonly history: ArtifactHistory
  readonly className?: string
}) {
  if (!status) return null
  return (
    <HeaderStatus failed={status.failed} className={className}>
      {status.text}
    </HeaderStatus>
  )
}

/** The current content with who last wrote it, or a created version with who created it. */
function VersionLine({
  entry,
  latest,
}: {
  readonly entry: VersionEntry
  readonly latest: boolean
}) {
  const messages = useArtifactMessages()
  const when = useWhen()
  const who = useWho()

  const writer = entry.frozen ? (entry.frozenBy ?? entry.author) : entry.author
  const name = who(writer, entry.frozen ? undefined : entry.origin)
  return (
    <>
      <Line
        title={
          entry.frozen ? messages.viewer.versionLabel(entry.version) : messages.versions.current
        }
        avatar={name?.avatar}
      >
        {entry.frozen
          ? messages.versions.createdBy(name?.text ?? null, when(entry.frozenAt ?? entry.updatedAt))
          : messages.versions.edited(name?.text ?? null, when(entry.updatedAt))}
      </Line>
      {entry.frozen && latest ? (
        <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">
          {messages.versions.latest}
        </span>
      ) : null}
    </>
  )
}

/** What the artifact held before something changed it: what, when, and who had left it so. */
function RestorePointLine({ point }: { readonly point: RestorePoint }) {
  const messages = useArtifactMessages().versions
  const when = useWhen()
  const name = useWho()(point.author, point.origin)
  return (
    <Line title={messages.restorePoint(point.reason)} avatar={name?.avatar}>
      {messages.leftBy(name?.text ?? null, when(point.createdAt))}
    </Line>
  )
}

function Line({
  title,
  avatar,
  children,
}: {
  readonly title: string
  readonly avatar: string | undefined
  readonly children: ReactNode
}) {
  return (
    <span className="flex min-w-0 flex-1 flex-col">
      <span className="text-[13px] font-medium tabular-nums">{title}</span>
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        {avatar ? <PersonAvatar name={avatar} size="xs" /> : null}
        <span className="min-w-0 truncate tabular-nums">{children}</span>
      </span>
    </span>
  )
}

/**
 * Who wrote or created something, as the reader can tell: "you", the Agent when its turn wrote it,
 * or someone of the conversation the artifact opens in. `avatar` is the name a picture is drawn
 * for; none for the Agent. Null when nobody can be named.
 */
function useWho(): (
  author: ArtifactAuthor,
  origin?: { readonly runId: string }
) => { readonly text: string; readonly avatar?: string } | null {
  const messages = useArtifactMessages().versions
  const user = useCurrentUser()
  const nameOf = useArtifactPeople()

  return (author, origin) => {
    if (origin) return { text: messages.agent }

    if (author.type === "user" && author.id === user?.id) {
      const own = user?.displayName ?? user?.email
      return { text: messages.you, ...(own ? { avatar: own } : {}) }
    }

    const name = nameOf(author)
    return name ? { text: name, avatar: name } : null
  }
}
