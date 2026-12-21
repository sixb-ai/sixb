import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@sixb/ui/components"
import { Layers } from "lucide-react"
import type { ArtifactTarget } from "../../artifacts/target"
import { useArtifactPanel } from "../artifact-panel"
import { useAgentMessages } from "../i18n"
import { ThreadArtifactItems, useThreadArtifacts } from "./thread-artifact-items"

/**
 * The artifacts the Agent published in this conversation, each one opening in the panel, and the
 * way to every artifact in the gallery. Everyone who reads the conversation lists them: its owner,
 * its participants, and an observer.
 */
export function ThreadArtifactsMenu({
  threadId,
  onOpen,
  withGallery = true,
}: {
  readonly threadId: string
  /** Opens one, where the menu is outside the conversation's panel, as an observer's header is. */
  readonly onOpen?: (target: ArtifactTarget) => void
  /** Link to the reader's gallery; off for an observer, whose gallery holds none of these. */
  readonly withGallery?: boolean
}) {
  const panel = useArtifactPanel()
  const messages = useAgentMessages().artifacts
  const artifacts = useThreadArtifacts(threadId)
  const open = onOpen ?? panel?.open
  if (!open || artifacts.length === 0) return null

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={messages.list(artifacts.length)}
          title={messages.list(artifacts.length)}
          className="gap-1.5 text-muted-foreground"
        >
          <Layers />
          <span className="tabular-nums">{artifacts.length}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        <DropdownMenuLabel>{messages.list(artifacts.length)}</DropdownMenuLabel>
        <ThreadArtifactItems artifacts={artifacts} onOpen={open} withGallery={withGallery} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
