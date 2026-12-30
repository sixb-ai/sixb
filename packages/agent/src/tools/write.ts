import { posix } from "node:path"
import type { JsonObject, JsonValue, ModelTool } from "@sixb/core/models"
import { agentToolErrorText } from "../model-adapters"
import { agentPath, type AgentSandboxHandle } from "../sandbox-handle"
import { objectInput, pathInput } from "./edit"
import {
  commitSandboxFile,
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
      // Written against what the model saw of the file, without loading it first. When the file
      // is something else, the commit says what, and where it really is: through a link it is
      // where the model may have read it.
      const path = agentPath(handle, input.path)
      const seen = seenFiles.get(posix.resolve(handle.sandbox.workingDirectory, path), callId)
      const attempt = await tryCommitSandboxFile(handle, {
        path,
        target: path,
        expected: seen?.whole ? `missing|${seen.fingerprint}` : "missing",
        bytes,
        tool: "write",
        signal,
      })
      if (!attempt.ok) {
        assertSeenWhole(seenFiles.get(attempt.realPath, callId), attempt.current, path)
      }
      const written = attempt.ok
        ? attempt
        : await commitSandboxFile(handle, {
            path,
            loaded: { kind: "file", realPath: attempt.realPath, fingerprint: attempt.current },
            bytes,
            tool: "write",
            signal,
          })
      seenFiles.recordWrite(written.realPath, written.fingerprint, true)
      return {
        path,
        created: written.created,
        lines: lineCount(input.content),
        bytes: bytes.byteLength,
      } satisfies WriteToolOutput
    },
    errorText: agentToolErrorText,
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
