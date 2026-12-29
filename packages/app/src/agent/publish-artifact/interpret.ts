import { backgroundOutput } from "../background/interpret"
import { artifactCommand, coerceBashOutput } from "../bash/interpret"
import type { NormalizedPart, NormalizedTool } from "../parts"
import { isArtifactKind, type PublishedArtifact, printedPublishes } from "./printed"

// The Agent publishes by running `sixb artifacts publish`. Earlier threads hold calls to the tools
// it had for that: `publish_artifact`, which with an id wrote the artifact's current version,
// `update_artifact`, which did that before it, and `publish_artifact_version`, which published the
// next version.
const PUBLISH_TOOLS = new Set(["publish_artifact", "update_artifact", "publish_artifact_version"])

function isPublishTool(toolName: string): boolean {
  return PUBLISH_TOOLS.has(toolName)
}

/** What a call to an earlier publish tool published, as its row in the work tells it. */
export interface PublishToolResult extends PublishedArtifact {
  readonly warnings: readonly { readonly message: string; readonly part?: string }[]
}

export function publishToolResult(tool: NormalizedTool): PublishToolResult | null {
  if (!isPublishTool(tool.toolName) || tool.state !== "output-available") return null
  const output = tool.output
  if (
    !isRecord(output) ||
    typeof output.artifactId !== "string" ||
    typeof output.version !== "number" ||
    typeof output.title !== "string" ||
    !isArtifactKind(output.kind)
  ) {
    return null
  }
  const warnings = Array.isArray(output.warnings) ? output.warnings : []
  return {
    artifactId: output.artifactId,
    version: output.version,
    ...(typeof output.revision === "number" ? { revision: output.revision } : {}),
    ...(typeof output.open === "boolean" ? { open: output.open } : {}),
    kind: output.kind,
    title: output.title,
    created: !isUpdate(tool),
    warnings: warnings.flatMap((warning) =>
      isRecord(warning) && typeof warning.message === "string"
        ? [
            {
              message: warning.message,
              ...(typeof warning.part === "string" ? { part: warning.part } : {}),
            },
          ]
        : []
    ),
  }
}

/** Whether a publish tool's call changed an artifact that was there before. */
export function isUpdate(tool: Pick<NormalizedTool, "toolName" | "input">): boolean {
  if (tool.toolName !== "publish_artifact") return isPublishTool(tool.toolName)
  // Some models sent "null" for no id.
  return isRecord(tool.input) && String(tool.input.id).trim().startsWith("art_")
}

/** The title a publish tool's call names, from its result or, until then, its input. */
export function publishTitle(tool: NormalizedTool): string {
  const published = publishToolResult(tool)
  if (published) return published.title
  return isRecord(tool.input) && typeof tool.input.title === "string" ? tool.input.title : ""
}

/** What one call published: itself, or by the commands it ran or waited for. */
function publishedBy(tool: NormalizedTool): readonly PublishedArtifact[] {
  if (isPublishTool(tool.toolName)) {
    const published = publishToolResult(tool)
    return published ? [published] : []
  }
  if (tool.state !== "output-available") return []

  const ran = tool.toolName === "bash" ? coerceBashOutput(tool.output) : null
  const printed = ran ? `${ran.stdout}\n${ran.stderr}\n` : ""
  return printedPublishes(`${printed}${backgroundOutput(tool)}`)
}

/**
 * Each artifact a turn published, once, as the turn last wrote it, in the order the turn first
 * published them; `created` when the turn created it, whatever it wrote to it after.
 */
export function turnArtifacts(parts: readonly NormalizedPart[]): PublishedArtifact[] {
  const byId = new Map<string, PublishedArtifact>()
  for (const part of parts) {
    if (part.kind !== "tool") continue
    for (const published of publishedBy(part.tool)) {
      const earlier = byId.get(published.artifactId)
      const latest = !earlier || writtenAfter(published, earlier) ? published : earlier
      const created = earlier?.created === true || published.created
      byId.set(published.artifactId, { ...latest, created })
    }
  }
  return [...byId.values()]
}

/** Whether one write came after another: by revision, else, before revisions, by version. */
function writtenAfter(later: PublishedArtifact, earlier: PublishedArtifact): boolean {
  if (later.revision !== undefined && earlier.revision !== undefined) {
    return later.revision > earlier.revision
  }
  return later.version > earlier.version
}

/**
 * The titles of what a finished turn last tried to publish and could not: a refused attempt that no
 * later publish of the same artifact, folder or title replaced.
 */
export function unpublishedTitles(parts: readonly NormalizedPart[]): string[] {
  const refused = new Map<string, string>()
  const folders = new Map<string, PublishedArtifact>()
  for (const part of parts) {
    if (part.kind !== "tool") continue
    const attempt = publishAttempt(part.tool)
    const published = publishedBy(part.tool)
    for (const { artifactId, title } of published) {
      refused.delete(artifactId)
      for (const [key, refusedTitle] of refused) if (refusedTitle === title) refused.delete(key)
    }
    if (!attempt) continue

    const [first] = published
    if (first) {
      refused.delete(attempt.key)
      folders.set(attempt.key, first)
    } else if (attempt.failed) {
      refused.set(attempt.key, attempt.title || folders.get(attempt.key)?.title || attempt.name)
    }
  }
  return [...new Set(refused.values())]
}

interface PublishAttempt {
  /** The artifact or the folder it publishes, else the title of the new one. */
  readonly key: string
  /** The title the call gives, when it gives one. */
  readonly title: string
  /** What to call it when nothing gave its title. */
  readonly name: string
  readonly failed: boolean
}

function publishAttempt(tool: NormalizedTool): PublishAttempt | null {
  if (isPublishTool(tool.toolName)) {
    const title = publishTitle(tool)
    const id = isRecord(tool.input) && typeof tool.input.id === "string" ? tool.input.id.trim() : ""
    return { key: id || title, title, name: "", failed: tool.state === "output-error" }
  }
  const command = artifactCommand(tool)
  if (command?.operation !== "publish") return null
  const ran = tool.state === "output-available" ? coerceBashOutput(tool.output) : null
  return {
    key: command.target,
    title: command.title,
    name: command.target,
    failed: tool.state === "output-error" || ran?.ok === false,
  }
}

/**
 * The ids of the artifacts a turn's commands are writing, their result still to come: those a
 * folder being published holds, as an earlier command of the turn left it.
 */
export function artifactsBeingWritten(parts: readonly NormalizedPart[]): string[] {
  const folders = new Map<string, string>()
  const writing = new Set<string>()
  for (const part of parts) {
    if (part.kind !== "tool") continue
    const command = artifactCommand(part.tool)
    if (!command) continue

    if (part.tool.state === "input-available") {
      const id = command.operation === "publish" ? folders.get(command.target) : undefined
      if (id) writing.add(id)
    } else if (command.operation === "pull") {
      folders.set(command.target, command.artifactId)
    } else {
      const [published] = publishedBy(part.tool)
      if (published) folders.set(command.target, published.artifactId)
    }
  }
  return [...writing]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
