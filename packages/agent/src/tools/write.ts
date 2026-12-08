import { posix } from "node:path"
import type { JsonObject, JsonValue, ModelTool } from "@sixb/core/models"
import { agentToolErrorText } from "../model-adapters"
import type { AgentSandboxHandle } from "../sandbox-handle"
import { objectInput, pathInput } from "./edit"
import {
  MAX_EDITED_FILE_BYTES,
  publicError,
  type SeenFile,
  type SeenFiles,
  tryCommitSandboxFile,
} from "./file-writes"

export const WRITE_TOOL_SPEC = {
  name: "write",
  strict: true,
  description:
    "Create a file, or replace one whole; missing parent directories are created. Replacing an existing file needs all of it read first, as it is now. To change part of a file, use edit. Prefer this over writing with bash.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Path relative to the working directory, or an absolute path in the run's context directory.",
      },
      content: { type: "string", description: "The file's whole new contents." },
    },
    required: ["path", "content"],
    additionalProperties: false,
  } satisfies JsonObject,
} as const

export interface WriteToolInput {
  readonly path: string
  readonly content: string
}

export interface WriteToolOutput {
  readonly path: string
  /** True when the file did not exist before. */
  readonly created: boolean
  readonly lines: number
  readonly bytes: number
}

export function createWriteTool(
  resolveSandbox: () => Promise<AgentSandboxHandle>,
  seenFiles: SeenFiles
): ModelTool<WriteToolInput> {
  return {
    ...WRITE_TOOL_SPEC,
    parseInput: parseWriteInput,
    async execute(input, { signal, callId }): Promise<JsonValue> {
      const bytes = new TextEncoder().encode(input.content)
      if (bytes.byteLength > MAX_EDITED_FILE_BYTES) {
        throw publicError(
          "write",
          `content is larger than ${MAX_EDITED_FILE_BYTES / 1024 / 1024} MiB: write it with bash.`
        )
      }
      const handle = await resolveSandbox()
      const seen = seenFiles.getForPath(handle.sandbox.workingDirectory, input.path, callId)
      const expected = seen?.whole ? `missing|${seen.fingerprint}` : "missing"

      let outcome = await tryCommitSandboxFile(handle, {
        path: input.path,
        target: input.path,
        expected,
        bytes,
        tool: "write",
        signal,
      })
      if (!outcome.ok) {
        // The file exists with a state we did not expect. Check SeenFiles against its physical
        // realPath: if the path went through a symlink to a file the model already read whole at
        // this exact fingerprint, commit against that realPath; otherwise refuse.
        const actualSeen = seenFiles.get(outcome.realPath, callId)
        assertSeenWhole(actualSeen, outcome.current, input.path)
        recordObservedRoot(seenFiles, handle.sandbox.workingDirectory, input.path, outcome.realPath)
        outcome = await tryCommitSandboxFile(handle, {
          path: input.path,
          target: outcome.realPath,
          expected: outcome.current,
          bytes,
          tool: "write",
          signal,
        })
        if (!outcome.ok) {
          const now = outcome.current === "missing" ? "was deleted" : "changed"
          const next = now === "was deleted" ? "Try again." : "Read all of it first."
          throw publicError(
            "write",
            `'${input.path}' ${now} while your write was being saved, so nothing was written. ${next}`
          )
        }
      }

      recordObservedRoot(seenFiles, handle.sandbox.workingDirectory, input.path, outcome.realPath)
      seenFiles.recordWrite(outcome.realPath, outcome.fingerprint, true)
      return {
        path: input.path,
        created: outcome.created,
        lines: lineCount(input.content),
        bytes: bytes.byteLength,
      } satisfies WriteToolOutput
    },
    errorText: agentToolErrorText,
  }
}

/** Derive the physical workingDirectory when a relative path resolved under a symlinked root. */
function recordObservedRoot(
  seenFiles: SeenFiles,
  workingDirectory: string,
  path: string,
  realPath: string
): void {
  if (posix.isAbsolute(path)) return
  const suffix = `/${posix.normalize(path)}`
  if (realPath.endsWith(suffix)) {
    seenFiles.recordRealRoot(workingDirectory, realPath.slice(0, -suffix.length) || "/")
  }
}

/** Replacing a file drops all of it: the model must have seen all of it, as it is now. */
function assertSeenWhole(seen: SeenFile | undefined, fingerprint: string, path: string): void {
  if (seen !== undefined && seen.fingerprint !== fingerprint) {
    throw publicError(
      "write",
      `'${path}' changed since you last read or changed it. Read all of it again first.`
    )
  }
  if (!seen?.whole) {
    throw publicError(
      "write",
      `you have not seen all of '${path}', and write replaces it whole: read the whole file first, or change part of it with edit.`
    )
  }
}

function lineCount(content: string): number {
  if (content === "") return 0
  const newlines = content.split("\n").length - 1
  return content.endsWith("\n") ? newlines : newlines + 1
}

function parseWriteInput(value: unknown): WriteToolInput {
  const input = objectInput(value, "write", ["path", "content"])
  const path = pathInput(input.path, "write")
  if (typeof input.content !== "string") throw publicError("write", "content must be a string.")
  return { path, content: input.content }
}
