import type { CommandResult, Sandbox } from "@sixb/core"
import type { JsonObject, JsonValue, ModelTool } from "@sixb/core/models"
import type { BackgroundCommandState, BackgroundCommands } from "../background-commands"
import { commandDirectory, loginShell } from "../login-shell"
import { agentToolErrorText } from "../model-adapters"
import type { AgentSandboxHandle } from "../sandbox-handle"

/** Long enough for a build or a test suite; the model asks for more when it expects longer. */
const DEFAULT_COMMAND_TIMEOUT_MS = 2 * 60_000
const MAX_COMMAND_TIMEOUT_MS = 10 * 60_000
const DEFAULT_MAX_OUTPUT_CHARS = 20_000

export const BASH_TOOL_SPEC = {
  name: "bash",
  strict: true,
  description:
    `Run a Bash command in the sandbox. It is stopped after ${durationText(DEFAULT_COMMAND_TIMEOUT_MS)} ` +
    `unless timeoutMs allows up to ${durationText(MAX_COMMAND_TIMEOUT_MS)}; a stopped command returns timedOut: true with its output so far.`,
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string" },
      cwd: {
        type: "string",
        description:
          "Leave it out to run in the working directory. Another folder: absolute, or relative to the working directory.",
      },
      timeoutMs: {
        type: "number",
        description: `Default ${DEFAULT_COMMAND_TIMEOUT_MS}; at most ${MAX_COMMAND_TIMEOUT_MS}.`,
      },
      run_in_background: {
        type: "boolean",
        description:
          "Return at once with an id and output file, for servers, watchers and long builds. You are told when it ends; use wait or stop, or read its file. No timeout; it ends with the run or a pause for approval, except in the user's folder on their computer, where it runs until it exits or is stopped.",
      },
    },
    required: ["command"],
    additionalProperties: false,
  } satisfies JsonObject,
} as const

interface BashToolInput {
  readonly command: string
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly run_in_background?: boolean
}

export interface BashToolOutput extends CommandResult {
  readonly stdoutTruncated: boolean
  readonly stderrTruncated: boolean
}

/**
 * Build the bash tool from a resolver that yields the sandbox on demand. The
 * resolver is awaited on the first command, not at tool-construction time, so
 * sandbox creation can run concurrently with the model's first response instead
 * of blocking the turn. A resolver rejection surfaces as a failed command.
 *
 * Its output holds the command's streams whole: the run's tools save an output too large for the
 * context to a file and keep {@link keptCommandOutput} of it (see tool-outputs.ts). A command run
 * in the background returns its {@link BackgroundCommandState} instead.
 */
export function createBashTool(
  resolveSandbox: () => Promise<AgentSandboxHandle>,
  background: BackgroundCommands
): ModelTool<BashToolInput> {
  return {
    ...BASH_TOOL_SPEC,
    parseInput: parseBashToolInput,
    async execute(input, { signal }): Promise<JsonValue> {
      if (input.run_in_background) {
        const started: BackgroundCommandState = await background.start({
          handle: await resolveSandbox(),
          command: input.command,
          ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
          signal,
        })
        return started as unknown as JsonValue
      }

      const { sandbox, env } = await resolveSandbox()
      const timeout = normalizeTimeout(input.timeoutMs)
      const shell = loginShell(input.command, {
        directory: commandDirectory(sandbox.workingDirectory, input.cwd),
        env,
      })
      const result = await sandbox.runCommand("bash", shell.args, {
        env: shell.env,
        timeout,
        signal,
      })

      let stderr = result.stderr
      if (result.outputTruncated) stderr = withNotice(stderr, truncationNotice(sandbox))
      if (result.timedOut) stderr = withNotice(stderr, timeoutNotice(timeout))
      const output: BashToolOutput = {
        ...result,
        stderr,
        stdoutTruncated: false,
        stderrTruncated: false,
      }
      return output as unknown as JsonValue
    },
    // A background start says why it refused, such as too many running already.
    errorText: (error) => agentToolErrorText(error, "The command failed."),
  }
}

function parseBashToolInput(value: unknown): BashToolInput {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("Bash tool input must be an object.")
  }
  const input = value as Record<string, unknown>
  if (typeof input.command !== "string" || input.command.length === 0) {
    throw new TypeError("Bash tool input.command must be a non-empty string.")
  }
  if (input.cwd !== undefined && typeof input.cwd !== "string") {
    throw new TypeError("Bash tool input.cwd must be a string when provided.")
  }
  if (input.timeoutMs !== undefined && typeof input.timeoutMs !== "number") {
    throw new TypeError("Bash tool input.timeoutMs must be a number when provided.")
  }
  if (input.run_in_background !== undefined && typeof input.run_in_background !== "boolean") {
    throw new TypeError("Bash tool input.run_in_background must be a boolean when provided.")
  }
  for (const key of Object.keys(input)) {
    if (!BASH_INPUT_KEYS.has(key)) {
      throw new TypeError(`Bash tool input contains unknown property '${key}'.`)
    }
  }
  // Some models fill an optional field they mean to leave out with "" or the string "null".
  const cwd = input.cwd === "" || input.cwd === "null" ? undefined : input.cwd
  return {
    command: input.command,
    ...(cwd === undefined ? {} : { cwd }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.run_in_background ? { run_in_background: true } : {}),
  }
}

const BASH_INPUT_KEYS: ReadonlySet<string> = new Set([
  "command",
  "cwd",
  "timeoutMs",
  "run_in_background",
])

function normalizeTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return DEFAULT_COMMAND_TIMEOUT_MS
  }
  return Math.min(Math.floor(timeoutMs), MAX_COMMAND_TIMEOUT_MS)
}

/**
 * Say why a command ended without its verdict, last, where the tail of a truncated stream keeps it:
 * the result's `timedOut` alone does not tell the model how long it had or that it can ask for more.
 */
function timeoutNotice(timeoutMs: number): string {
  const limit = durationText(timeoutMs)
  const more =
    timeoutMs < MAX_COMMAND_TIMEOUT_MS
      ? ` Pass a larger timeoutMs, up to ${MAX_COMMAND_TIMEOUT_MS}, to give it longer.`
      : " That is the most a command can have: split the work or make it faster."
  return `[SixbAgent] The command was stopped after ${limit}, its timeout.${more}`
}

/** What the sandbox dropped of a command's output: the rest of a stream past its limit. */
function truncationNotice(sandbox: Sandbox): string {
  const bytes = sandbox.maxCommandOutput
  const limit =
    bytes === undefined ? "part" : bytes % MIB === 0 ? `${bytes / MIB} MiB` : `${bytes} bytes`
  return `[SixbAgent] The sandbox kept the first ${limit} of each of the command's streams and dropped the rest. Write long output to a file and read it in parts.`
}

const MIB = 1024 * 1024

function withNotice(stderr: string, notice: string): string {
  return stderr === "" || stderr.endsWith("\n") ? `${stderr}${notice}` : `${stderr}\n${notice}`
}

/** `2 minutes`, or `90 seconds` when it is not a whole number of minutes. */
function durationText(ms: number): string {
  return ms % 60_000 === 0 ? plural(ms / 60_000, "minute") : plural(ms / 1000, "second")
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`
}

/**
 * What a command's message part keeps of an output saved to a file: each stream within
 * 20,000 characters, as the app and `sixb threads messages` show it.
 */
export function keptCommandOutput(output: CommandResult): BashToolOutput {
  return truncateCommandResult(output)
}

function truncateCommandResult(result: CommandResult): BashToolOutput {
  // stdout is usually a Sixb API JSON response: compact it (and, if still oversized, keep a valid
  // structural prefix) so both the model and the chat UI receive parseable JSON rather than a body
  // cut mid-structure. stderr is diagnostics, so it just gets a lossless-in-the-middle text trim.
  const stdout = compressStdout(result.stdout, DEFAULT_MAX_OUTPUT_CHARS)
  const stderr = truncateText(result.stderr, DEFAULT_MAX_OUTPUT_CHARS)
  return {
    ...result,
    stdout: stdout.text,
    stderr: stderr.text,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
  }
}

interface TruncateResult {
  readonly text: string
  readonly truncated: boolean
}

/**
 * Fit a command's stdout under `maxChars`, preferring to keep it valid JSON.
 *
 * The agent's commands (and any `jq` pretty-printing it adds) mostly produce JSON API responses. We
 * compress in the order the field recommends — reformat first, drop data only if we must:
 *   1. Under budget already → leave it untouched.
 *   2. Valid JSON → re-serialize compact; whitespace alone often brings it under budget with zero
 *      data loss (compact JSON is also fewer tokens and no worse for model comprehension).
 *   3. Still oversized JSON array → keep the largest whole-element prefix that fits, as a bare array
 *      (same shape the caller expects, still valid JSON, just fewer rows).
 *   4. Oversized JSON object → return a valid JSON preview that tells the agent to narrow the call.
 *   5. Oversized non-JSON → middle-truncate the text.
 */
export function compressStdout(text: string, maxChars: number): TruncateResult {
  if (text.length <= maxChars) return { text, truncated: false }

  const json = tryParseJsonDocument(text)
  if (json !== undefined) {
    const compact = JSON.stringify(json)
    if (compact.length <= maxChars) return { text: compact, truncated: false }
    if (Array.isArray(json)) return { text: fitJsonArrayPrefix(json, maxChars), truncated: true }
    if (typeof json === "object" && json !== null) {
      return { text: fitJsonObjectPreview(json, compact, maxChars), truncated: true }
    }
    return truncateText(compact, maxChars)
  }

  return truncateText(text, maxChars)
}

/** A parseable diagnostic plus as much leading source JSON as the budget allows. */
function fitJsonObjectPreview(value: object, compact: string, maxChars: number): string {
  const base = {
    _sixbOutputTruncated: true,
    message:
      "Command output exceeded the tool limit; rerun with a smaller limit or narrower query.",
    topLevelKeys: Object.keys(value).slice(0, 50),
    preview: "",
  }
  if (JSON.stringify(base).length > maxChars) {
    const minimal = JSON.stringify({ _sixbOutputTruncated: true })
    return minimal.length <= maxChars ? minimal : "{}"
  }

  let low = 0
  let high = compact.length
  let best = ""
  while (low <= high) {
    const length = (low + high) >> 1
    const candidate = JSON.stringify({ ...base, preview: compact.slice(0, length) })
    if (candidate.length <= maxChars) {
      best = candidate
      low = length + 1
    } else {
      high = length - 1
    }
  }
  return best || JSON.stringify(base)
}

/** The largest whole-element prefix of `items` whose compact JSON fits under `maxChars`. */
function fitJsonArrayPrefix(items: readonly unknown[], maxChars: number): string {
  let low = 0
  let high = items.length
  let best = 0
  while (low <= high) {
    const mid = (low + high) >> 1
    if (JSON.stringify(items.slice(0, mid)).length <= maxChars) {
      best = mid
      low = mid + 1
    } else {
      high = mid - 1
    }
  }
  return JSON.stringify(items.slice(0, best))
}

/** JSON.parse, but only for object/array documents — never a bare number/string/bool. */
function tryParseJsonDocument(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

/** Keep the head and tail, dropping the middle — so trailing errors and exit lines survive. */
function truncateText(text: string, maxChars: number): TruncateResult {
  if (text.length <= maxChars) return { text, truncated: false }
  const marker = `\n…[SixbAgent] output truncated to ${maxChars} characters]…\n`
  const budget = Math.max(0, maxChars - marker.length)
  const head = Math.ceil(budget / 2)
  const tail = budget - head
  return {
    text: text.slice(0, head) + marker + (tail > 0 ? text.slice(text.length - tail) : ""),
    truncated: true,
  }
}
