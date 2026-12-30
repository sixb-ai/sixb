import { useMemo } from "react"
import { useSharedGuest } from "../shared-session"
import { versionAddress } from "./file-source"
import type { ArtifactVersion } from "./queries"
import { artifactLink } from "./target"
import { useArtifactView } from "./view-context"

/** A link to a part of the artifact shown, or with `open`, to a board full screen. */
export type PartLink = (part: string, options?: { readonly open?: boolean }) => string

/**
 * Links to the parts of the version shown, as people share them: the latest is followed, an
 * earlier one or a restore point pinned. Null for a reader without the artifact's page to link to:
 * a shared link's guest, or an observer.
 */
export function usePartLink(shown: ArtifactVersion): PartLink | null {
  const { artifactId, ref } = versionAddress(shown)
  const view = useArtifactView()
  const guest = useSharedGuest() !== null
  const latestVersion = view?.latestVersion
  const links = view?.pageLinks === true && !guest

  return useMemo(
    () =>
      links
        ? (part, { open = false } = {}) =>
            artifactLink(
              { type: "artifact", artifactId, version: ref, part, open },
              latestVersion,
              location.origin
            )
        : null,
    [links, artifactId, ref, latestVersion]
  )
}
