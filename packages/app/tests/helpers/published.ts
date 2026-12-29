import type { AgentPublishedArtifact } from "@sixb/client"
import type { NormalizedPart, NormalizedTool } from "../../src/agent/parts"

/** A bash call as the chat gets it: what the command printed, and how it ended. */
export function ran(
  command: string,
  result: {
    readonly stdout?: string
    readonly stderr?: string
    readonly exitCode?: number
    readonly timedOut?: boolean
  } = {}
): { readonly kind: "tool"; readonly tool: NormalizedTool } {
  const { stdout = "", stderr = "", exitCode = 0, timedOut } = result
  return {
    kind: "tool",
    tool: {
      toolName: "bash",
      state: "output-available",
      input: { command },
      output: { exitCode, stdout, stderr, durationMs: 900, ...(timedOut ? { timedOut } : {}) },
    },
  }
}

/** A bash call whose command still runs. */
export function running(command: string): NormalizedPart {
  return {
    kind: "tool",
    tool: { toolName: "bash", state: "input-available", input: { command } },
  }
}

export interface Publish {
  readonly id: string
  readonly title: string
  readonly kind?: string
  readonly version?: number
  readonly revision?: number
  readonly created?: boolean
}

/** What `sixb artifacts publish` prints: that it published on stderr, its result on stdout. */
export function publishOutput(publish: Publish) {
  const { id, title, kind = "document", version = 1, revision = 1, created = true } = publish
  const published = { id, address: `artifact:${id}`, kind, title, version, revision, created }
  return {
    stdout: `${JSON.stringify({ ...published, warnings: [] })}\n`,
    stderr: `${JSON.stringify({ published })}\n`,
  }
}

/** What Sixb recorded of a publish: on the live stream, then with the saved reply. */
export function recorded(publish: Publish): AgentPublishedArtifact {
  const { id, title, version = 1, revision = 1, created = true } = publish
  return { artifactId: id, kind: "document", title, version, revision, created }
}

/** A bash call that published a folder. */
export function publishRan(folder: string, publish: Publish): NormalizedPart {
  return ran(`sixb artifacts publish ${folder}`, publishOutput(publish))
}
