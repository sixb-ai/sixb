import { ARTIFACT_KINDS } from "@sixb/core/artifacts"
import type { ArtifactKindName } from "../../artifacts/kind-icon"

/** What one publish wrote. */
export interface PublishedArtifact {
  readonly artifactId: string
  readonly version: number
  /** The artifact's revision once written: absent from calls made before open versions. */
  readonly revision?: number
  readonly kind: ArtifactKindName
  readonly title: string
  /** Whether it created the artifact, rather than changed one that was there before. */
  readonly created: boolean
}

/**
 * What `sixb artifacts publish` commands printed, for the step that ran them. What a turn published
 * comes from Sixb's own record, never from here: a pipe or a redirection may hide any of it.
 */
export interface PrintedPublishes {
  /** Each publish that says so, once, in order. */
  readonly published: readonly PublishedArtifact[]
  /** What the last one found wrong with what it published. */
  readonly warnings: readonly string[]
  /** Why a command was refused. */
  readonly refusal?: string
}

export function printedPublishes(output: string): PrintedPublishes {
  const published: PublishedArtifact[] = []
  let warnings: readonly string[] = []
  let refusal: string | undefined

  for (const printed of printedObjects(output)) {
    if (isRecord(printed.error) && typeof printed.error.message === "string") {
      refusal = printed.error.message.replace(/^\[Sixb\w*\] /, "")
      continue
    }
    // Each says it on stderr as soon as it is so, and again in its result on stdout.
    const artifact = readPublish(isRecord(printed.published) ? printed.published : printed)
    if (!artifact) continue

    if (Array.isArray(printed.warnings)) warnings = readWarnings(printed.warnings)
    const again = published.some(
      ({ artifactId, revision }) =>
        artifactId === artifact.artifactId && revision === artifact.revision
    )
    if (!again) published.push(artifact)
  }
  return { published, warnings, ...(refusal === undefined ? {} : { refusal }) }
}

/** The JSON objects an output holds: one to a line, or spread over lines as `jq` prints them. */
function printedObjects(output: string): Record<string, unknown>[] {
  const objects: Record<string, unknown>[] = []
  let spread: string[] | null = null
  for (const line of output.split("\n")) {
    if (line === "{") spread = []
    spread?.push(line)
    if (spread && line !== "}") continue

    const object = line.startsWith("{") || spread ? parseObject(spread?.join("\n") ?? line) : null
    if (object) objects.push(object)
    spread = null
  }
  return objects
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

function readPublish(value: Record<string, unknown>): PublishedArtifact | null {
  // `created` tells a publish from a pull, which prints the rest of these too.
  if (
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
    kind: value.kind,
    title: value.title,
    created: value.created,
  }
}

/** Each warning, after the part of the artifact it is about. */
export function readWarnings(warnings: readonly unknown[]): string[] {
  return warnings.flatMap((warning) => {
    if (!isRecord(warning) || typeof warning.message !== "string") return []
    const { part, message } = warning
    return [typeof part === "string" ? `${part}: ${message}` : message]
  })
}

export function isArtifactKind(value: unknown): value is ArtifactKindName {
  return (ARTIFACT_KINDS as readonly unknown[]).includes(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
