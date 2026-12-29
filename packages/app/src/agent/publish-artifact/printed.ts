import { ARTIFACT_KINDS } from "@sixb/core/artifacts"
import type { ArtifactKindName } from "../../artifacts/kind-icon"

/** What one publish wrote. */
export interface PublishedArtifact {
  readonly artifactId: string
  readonly version: number
  /** The artifact's revision once written: absent from calls made before revisions. */
  readonly revision?: number
  /** Whether the version written stays open; absent from calls made before open versions. */
  readonly open?: boolean
  readonly kind: ArtifactKindName
  readonly title: string
  /** Whether it created the artifact, rather than changed one that was there before. */
  readonly created: boolean
}

/**
 * What the `sixb artifacts publish` commands of a call printed that they published, in order. Each
 * says it on stderr as soon as it is so, and again in its result on stdout: a command that timed
 * out while checking, or whose result went to a file or to `jq`, published all the same.
 */
export function printedPublishes(output: string): PublishedArtifact[] {
  const published: PublishedArtifact[] = []
  for (const line of output.split("\n")) {
    const artifact = readPublish(line)
    const again = published.some(
      (earlier) =>
        earlier.artifactId === artifact?.artifactId && earlier.revision === artifact.revision
    )
    if (artifact && !again) published.push(artifact)
  }
  return published
}

function readPublish(line: string): PublishedArtifact | null {
  if (!line.startsWith("{") || !line.includes('"artifact:')) return null
  let printed: unknown
  try {
    printed = JSON.parse(line)
  } catch {
    return null
  }
  const value = isRecord(printed) && isRecord(printed.published) ? printed.published : printed
  // `created` tells a publish from a pull, which prints the rest of these too.
  if (
    !isRecord(value) ||
    typeof value.id !== "string" ||
    typeof value.version !== "number" ||
    typeof value.revision !== "number" ||
    typeof value.title !== "string" ||
    typeof value.created !== "boolean" ||
    !isArtifactKind(value.kind)
  ) {
    return null
  }
  return {
    artifactId: value.id,
    version: value.version,
    revision: value.revision,
    open: true,
    kind: value.kind,
    title: value.title,
    created: value.created,
  }
}

export function isArtifactKind(value: unknown): value is ArtifactKindName {
  return (ARTIFACT_KINDS as readonly unknown[]).includes(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
