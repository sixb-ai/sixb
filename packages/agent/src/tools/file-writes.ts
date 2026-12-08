import { randomUUID } from "node:crypto"
import { posix } from "node:path"
import { AgentToolPublicError, type CommandResult } from "@sixb/core"
import { AgentToolExecutionError } from "../errors"
import { type AgentSandboxHandle, contextPath } from "../sandbox-handle"

/** The largest file `edit` changes and `write` writes: a whole file passes through the harness. */
export const MAX_EDITED_FILE_BYTES = 1024 * 1024

const COMMAND_TIMEOUT_MS = 30_000
/**
 * Contents travel as base64 in an environment variable, a few calls for a large file: Linux caps
 * one variable at 128 KiB, and a sandbox has no stdin or file API that reaches every root.
 */
const CHUNK_CHARACTERS = 96 * 1024

/** What the model knows of a file: the version it last saw, and whether it saw every line. */
export interface SeenFile {
  readonly fingerprint: string
  readonly whole: boolean
}

/**
 * What a run's model has seen of each file, by real path: the pages `read` showed it, and the
 * versions `edit` and `write` left.
 *
 * `write` replaces an existing file only when the model saw all of it as it is now, so it never
 * drops lines the model was not shown. `edit` needs no read, since `old_string` must match the
 * file as it is, but says so when the file is not the version the model last saw.
 *
 * The model reads a step's results at its next step, so a call never counts the reads of its own.
 */
export class SeenFiles {
  /** By real path, oldest first: the last `edit` or `write`, then the reads since. */
  readonly #files = new Map<string, Seen[]>()
  /** Each read's page by its tool call, for the context guard to say when it cut one. */
  readonly #pages = new Map<string, SeenPage>()
  /** Observed physical root for a workingDirectory (e.g. macOS `/var` -> `/private/var`). */
  readonly #realRoots = new Map<string, string>()

  /** What the model knew of the file when it made the calls of `step`. */
  get(realPath: string, step: string): SeenFile | undefined {
    const known = (this.#files.get(realPath) ?? []).filter(
      (seen) => seen.kind === "write" || seen.step !== step
    )
    const latest = known.at(-1)
    if (latest === undefined) return undefined

    const version = known.filter((seen) => seen.fingerprint === latest.fingerprint)
    const written = version.some((seen) => seen.kind === "write" && seen.whole)
    return { fingerprint: latest.fingerprint, whole: written || readWhole(version) }
  }

  /** Look up a path resolved against `workingDirectory` (or its observed physical root). */
  getForPath(workingDirectory: string, path: string, step: string): SeenFile | undefined {
    const direct = posix.resolve(workingDirectory, path)
    const seen = this.get(direct, step)
    if (seen !== undefined) return seen
    const realRoot = this.#realRoots.get(workingDirectory)
    return realRoot ? this.get(posix.resolve(realRoot, path), step) : undefined
  }

  /** Remember the physical workingDirectory once observed, so future lookups hit without a probe. */
  recordRealRoot(workingDirectory: string, realRoot: string): void {
    if (realRoot && realRoot !== workingDirectory) {
      this.#realRoots.set(workingDirectory, realRoot)
    }
  }

  /** `read` showed lines `from` to `to` of this version, the file's last line among them if `end`. */
  recordRead(
    realPath: string,
    fingerprint: string,
    page: { readonly from: number; readonly to: number; readonly end: boolean },
    call: { readonly step: string; readonly toolCallId: string }
  ): void {
    const seen: SeenPage = { kind: "read", fingerprint, step: call.step, ...page }
    this.#pages.set(call.toolCallId, seen)
    this.#files.set(realPath, [...(this.#files.get(realPath) ?? []), seen])
  }

  /** The context guard cut a read's page before the model read it, after `shownThrough`. */
  recordCut(toolCallId: string, shownThrough: number): void {
    const page = this.#pages.get(toolCallId)
    if (page === undefined) return

    page.to = Math.min(page.to, shownThrough)
    page.end = false
  }

  /** `edit` or `write` left this version: the model knows all of it when `whole`. */
  recordWrite(realPath: string, fingerprint: string, whole: boolean): void {
    this.#files.set(realPath, [{ kind: "write", fingerprint, whole }])
  }
}

type Seen =
  | { readonly kind: "write"; readonly fingerprint: string; readonly whole: boolean }
  | SeenPage

/** A page `read` showed: lines `from` to `to`, the file's last line among them if `end`. */
interface SeenPage {
  readonly kind: "read"
  readonly fingerprint: string
  /** The model call whose step made the read. */
  readonly step: string
  readonly from: number
  to: number
  end: boolean
}

/** Whether the pages, in any order, cover a version from line 1 to its last line. */
function readWhole(seen: readonly Seen[]): boolean {
  const pages = seen
    .filter((page): page is SeenPage => page.kind === "read")
    .sort((a, b) => a.from - b.from)
  const last = pages.find((page) => page.end)?.to
  if (last === undefined) return false

  let through = 0
  for (const page of pages) {
    if (page.from > through + 1) break
    through = Math.max(through, page.to)
  }
  return through >= last
}

export type LoadedSandboxFile =
  | { readonly kind: "missing" }
  | {
      readonly kind: "file"
      readonly realPath: string
      readonly fingerprint: string
      readonly bytes: Uint8Array
    }

/** Read a whole file for `edit` or `write`: where it really is, its fingerprint and its bytes. */
export async function loadSandboxFile(
  handle: AgentSandboxHandle,
  input: { readonly path: string; readonly tool: string; readonly signal: AbortSignal }
): Promise<LoadedSandboxFile> {
  const result = await run(handle, input.tool, input.signal, LOAD_SCRIPT, [
    input.path,
    contextPath(handle),
    String(MAX_EDITED_FILE_BYTES),
  ])
  if (result.exitCode === 10) return { kind: "missing" }
  if (result.exitCode !== 0) throw pathError(input.tool, input.path, result)

  const [fingerprint = "", realPath = "", ...contents] = result.stdout.split("\n")
  const bytes = Buffer.from(contents.join(""), "base64")
  if (!isFingerprint(fingerprint) || bytes.byteLength !== Number(fingerprint.split(":")[1])) {
    throw publicError(input.tool, `'${input.path}' changed while it was being read; try again.`)
  }
  return {
    kind: "file",
    realPath: realPath || input.path,
    fingerprint,
    bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
  }
}

export interface CommittedSandboxFile {
  readonly realPath: string
  readonly fingerprint: string
  readonly created: boolean
}

export type CommitOutcome =
  | ({ readonly ok: true } & CommittedSandboxFile)
  | { readonly ok: false; readonly current: string; readonly realPath: string }

/**
 * Write `bytes` over the file `loaded` found when it is still that file (or create it when it was
 * missing), keeping an existing file's mode. Missing parent directories are created inside the
 * run's roots. Errors name `path`, as the model wrote it. Returns where the file is and its new
 * fingerprint.
 */
export async function commitSandboxFile(
  handle: AgentSandboxHandle,
  input: {
    readonly path: string
    readonly loaded: LoadedSandboxFile
    readonly bytes: Uint8Array
    readonly tool: string
    readonly signal: AbortSignal
  }
): Promise<CommittedSandboxFile> {
  const { loaded } = input
  const target = loaded.kind === "file" ? loaded.realPath : input.path
  const expected = loaded.kind === "file" ? loaded.fingerprint : "missing"
  const outcome = await tryCommitSandboxFile(handle, {
    path: input.path,
    target,
    expected,
    bytes: input.bytes,
    tool: input.tool,
    signal: input.signal,
  })
  if (!outcome.ok) {
    const now =
      outcome.current === "missing"
        ? "was deleted"
        : loaded.kind === "missing"
          ? "was created"
          : "changed"
    // A write replaces what is there now, so the model has to see it first.
    const next =
      input.tool === "write" && now !== "was deleted" ? "Read all of it first." : "Try again."
    throw publicError(
      input.tool,
      `'${input.path}' ${now} while your ${input.tool} was being saved, so nothing was written. ${next}`
    )
  }
  return outcome
}

/**
 * Attempt to write `bytes` when the file's current state matches `expected` (one or more
 * `|`-separated fingerprints or `"missing"`). Returns `{ ok: false, current, realPath }` on a
 * mismatch without touching the file.
 *
 * Files larger than one inline env chunk (~72 KiB) are staged in one `sandbox.writeFiles` call
 * when the context directory lies inside the working directory, avoiding up to 14 sequential
 * staging commands.
 */
export async function tryCommitSandboxFile(
  handle: AgentSandboxHandle,
  input: {
    readonly path: string
    readonly target: string
    readonly expected: string
    readonly bytes: Uint8Array
    readonly tool: string
    readonly signal: AbortSignal
  }
): Promise<CommitOutcome> {
  const root = posix.resolve(handle.sandbox.workingDirectory)
  const context = contextPath(handle)
  const canStageViaWriteFiles = context === root || context.startsWith(`${root}/`)
  // 3 raw bytes become 4 base64 characters; past CHUNK_CHARACTERS an inline env var will not fit.
  const exceedsInlineChunk = Math.ceil(input.bytes.byteLength / 3) * 4 > CHUNK_CHARACTERS

  let stage = ""
  let stageMode = ""
  let inlineChunk: string | undefined

  if (exceedsInlineChunk && canStageViaWriteFiles) {
    stage = posix.join(context, "tmp", `sixb-write-${randomUUID()}`)
    stageMode = "raw"
    try {
      await handle.sandbox.writeFiles([{ path: stage, contents: input.bytes }])
    } catch (error) {
      input.signal.throwIfAborted()
      throw new AgentToolExecutionError(input.tool, { cause: error })
    }
    input.signal.throwIfAborted()
  } else {
    const encoded = Buffer.from(input.bytes).toString("base64")
    let offset = 0
    for (; offset + CHUNK_CHARACTERS < encoded.length; offset += CHUNK_CHARACTERS) {
      const result = await run(
        handle,
        input.tool,
        input.signal,
        STAGE_SCRIPT,
        [stage],
        encoded.slice(offset, offset + CHUNK_CHARACTERS)
      )
      if (result.exitCode !== 0 || !result.stdout.trim()) {
        throw new AgentToolExecutionError(input.tool, {
          cause: new Error(result.stderr.trim() || `Staging exited with code ${result.exitCode}.`),
        })
      }
      stage = result.stdout.trim()
    }
    inlineChunk = encoded.slice(offset)
  }

  const result = await run(
    handle,
    input.tool,
    input.signal,
    COMMIT_SCRIPT,
    [input.target, context, input.expected, stage, stageMode],
    inlineChunk
  )
  if (result.exitCode === 15) {
    const [current = "", realPath = ""] = result.stdout.split("\n")
    return { ok: false, current: current.trim(), realPath: realPath || input.path }
  }
  if (result.exitCode !== 0) throw pathError(input.tool, input.path, result)

  const [fingerprint = "", realPath = "", status = ""] = result.stdout.split("\n")
  if (!isFingerprint(fingerprint)) {
    throw new AgentToolExecutionError(input.tool, {
      cause: new Error(`Unexpected output: ${result.stdout.slice(0, 200)}`),
    })
  }
  return {
    ok: true,
    realPath: realPath || input.path,
    fingerprint,
    created: status === "created",
  }
}

export function publicError(tool: string, message: string): AgentToolPublicError {
  return new AgentToolPublicError(`[SixbAgent] ${tool}: ${message}`)
}

async function run(
  handle: AgentSandboxHandle,
  tool: string,
  signal: AbortSignal,
  script: string,
  args: readonly string[],
  chunk?: string
): Promise<CommandResult> {
  let result: CommandResult
  try {
    result = await handle.sandbox.runCommand("bash", ["-c", script, `sixb-${tool}`, ...args], {
      cwd: handle.sandbox.workingDirectory,
      env: { ...(handle.env ?? {}), ...(chunk === undefined ? {} : { SIXB_CHUNK: chunk }) },
      timeout: COMMAND_TIMEOUT_MS,
      signal,
    })
  } catch (error) {
    signal.throwIfAborted()
    throw new AgentToolExecutionError(tool, { cause: error })
  }
  signal.throwIfAborted()
  return result
}

function pathError(tool: string, path: string, result: CommandResult): Error {
  switch (result.exitCode) {
    case 10:
      return publicError(tool, `'${path}' does not exist.`)
    case 11:
      return publicError(
        tool,
        `'${path}' resolves outside the working directory and the run's context directory.`
      )
    case 12:
      return publicError(tool, `'${path}' is a directory, not a file.`)
    case 13:
      return publicError(tool, `'${path}' is not a regular file.`)
    case 14:
      return publicError(
        tool,
        `'${path}' is larger than ${MAX_EDITED_FILE_BYTES / 1024 / 1024} MiB: change it with bash.`
      )
    default:
      return new AgentToolExecutionError(tool, {
        cause: new Error(
          result.stderr.trim() || `Sandbox command exited with code ${result.exitCode}.`
        ),
      })
  }
}

export function isFingerprint(value: string): boolean {
  return /^\d+:\d+$/.test(value)
}

/**
 * Bash functions shared with `read`: a file's fingerprint as `crc:size` from `cksum`, and a real
 * path on one line (empty when the path holds a newline, which then goes unrecorded). Neither
 * needs `tr` or `awk`, which some sandbox images lack.
 */
export const FINGERPRINT_FUNCTIONS = `fingerprint() {
  local sum rest
  sum="$(cksum < "$1")" || return 1
  rest="\${sum#* }"
  printf '%s:%s\\n' "\${sum%% *}" "\${rest%% *}"
}
print_path() {
  case "$1" in *$'\\n'*) printf '\\n' ;; *) printf '%s\\n' "$1" ;; esac
}`

// The run's roots, and the requested path made absolute.
const ROOTS = `root="$(pwd -P)"
context="$root"
if [ -d "$2" ]; then context="$(cd -P -- "$2" && pwd)"; fi
inside() { case "$1" in "$root"/*|"$context"/*) return 0 ;; esac; return 1; }
case "$1" in /*) requested="$1" ;; *) requested="$root/$1" ;; esac
${FINGERPRINT_FUNCTIONS}`

// Prints the fingerprint, the real path, then the contents as base64 over as many lines as it takes.
const LOAD_SCRIPT = `set -u
${ROOTS}
[ -e "$requested" ] || exit 10
target="$(realpath "$requested")" || exit 10
inside "$target" || exit 11
[ ! -d "$target" ] || exit 12
[ -f "$target" ] || exit 13
sum="$(fingerprint "$target")" || exit 19
[ "\${sum#*:}" -le "$3" ] || exit 14
printf '%s\\n' "$sum"
print_path "$target"
base64 < "$target"`

// Appends one chunk of base64 to a staging file, made on the first call; prints its path.
const STAGE_SCRIPT = `set -eu
stage="\${1:-}"
if [ -z "$stage" ]; then stage="$(mktemp "\${TMPDIR:-/tmp}/sixb-write.XXXXXX")"; fi
printf '%s' "$SIXB_CHUNK" >> "$stage"
printf '%s' "$stage"`

// Writes when the file is still what the run expects ($3 is one or more `|`-separated fingerprints
// or `missing`); exit 15 prints the current fingerprint and real path instead. When $5 is `raw`,
// $4 already holds the decoded bytes (written via sandbox.writeFiles); otherwise decodes base64 in
// full before touching the file, and writes through it (cat >) so its mode and links stay.
const COMMIT_SCRIPT = `set -u
stage="\${4:-}"
stage_mode="\${5:-}"
cleanup() { [ -z "$stage" ] || rm -f "$stage"; }
${ROOTS}
if [ -L "$requested" ] && [ ! -e "$requested" ]; then cleanup; exit 11; fi
if [ -e "$requested" ]; then
  target="$(realpath "$requested")" || { cleanup; exit 19; }
  inside "$target" || { cleanup; exit 11; }
  [ ! -d "$target" ] || { cleanup; exit 12; }
  [ -f "$target" ] || { cleanup; exit 13; }
  current="$(fingerprint "$target")" || { cleanup; exit 19; }
else
  dir="$(dirname -- "$requested")"
  while [ ! -d "$dir" ]; do dir="$(dirname -- "$dir")"; done
  inside "$(cd -P -- "$dir" && pwd)/" || { cleanup; exit 11; }
  mkdir -p -- "$(dirname -- "$requested")" || { cleanup; exit 19; }
  parent="$(cd -P -- "$(dirname -- "$requested")" && pwd)"
  inside "$parent/" || { cleanup; exit 11; }
  target="$parent/$(basename -- "$requested")"
  current=missing
fi
case "|$3|" in
  *"|$current|"*) ;;
  *)
    cleanup
    printf '%s\\n' "$current"
    [ "$current" = missing ] || print_path "$target"
    exit 15
    ;;
esac
if [ "$stage_mode" = raw ] && [ -n "$stage" ]; then
  cat "$stage" > "$target" || { cleanup; exit 19; }
  rm -f "$stage"
else
  decoded="$(mktemp "\${TMPDIR:-/tmp}/sixb-write.XXXXXX")" || { cleanup; exit 19; }
  if [ -n "$stage" ]; then
    printf '%s' "\${SIXB_CHUNK:-}" >> "$stage"
    base64 -d < "$stage" > "$decoded" || { rm -f "$stage" "$decoded"; exit 19; }
    rm -f "$stage"
  else
    printf '%s' "\${SIXB_CHUNK:-}" | base64 -d > "$decoded" || { rm -f "$decoded"; exit 19; }
  fi
  cat "$decoded" > "$target" || { rm -f "$decoded"; exit 19; }
  rm -f "$decoded"
fi
fingerprint "$target"
print_path "$target"
if [ "$current" = missing ]; then printf 'created\\n'; else printf 'updated\\n'; fi`
