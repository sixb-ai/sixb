// Interpret the single `bash` tool into a human-friendly view. Sixb interactions go through a
// stable CLI command tree, so the UI only needs to tokenize one command and identify its group and
// operation. Plain shell commands and the initial skill read keep neutral fallbacks.

import { type AgentMessages, en } from "../i18n/en"
import { type MemoryFile, memoryFile, memoryFileLabel, mentionsMemory } from "../memory-paths"
import type { NormalizedPart, NormalizedTool } from "../parts"
import { printedPublishes } from "../publish-artifact/printed"
import { commandInvocation, executableName, lexShellCommand, type ShellSegment } from "./shell"

/** The bash tool input as authored by the agent. */
export interface BashInput {
  readonly command: string
  readonly cwd?: string
  readonly timeoutMs?: number
}

const CLI_COMMANDS = {
  project: ["show"],
  ontology: ["list", "get"],
  objects: ["inspect", "list", "get", "search", "query", "count", "exists", "facets", "links"],
  telemetry: ["latest", "history", "query"],
  actions: ["list", "get", "request"],
  "action-runs": ["list", "get"],
  files: ["upload", "download"],
  artifacts: ["publish", "pull", "check", "list", "get", "version", "parts"],
  workflows: ["list", "get", "start"],
  "workflow-runs": ["list", "get"],
  datasets: ["list", "get", "versions", "rows"],
  syncs: ["list", "get"],
  "sync-runs": ["list"],
  pipelines: ["list", "get"],
  "pipeline-runs": ["list", "get"],
  models: ["list", "get", "text", "image", "speech", "transcribe", "calls"],
  api: ["get", "post"],
  memory: ["get", "save", "pull"],
  threads: ["messages", "search"],
} as const

type CliGroup = keyof typeof CLI_COMMANDS
type CliCommandName = {
  [Group in CliGroup]: `${Group}.${(typeof CLI_COMMANDS)[Group][number]}`
}[CliGroup]

type SixbCommandName =
  | "help"
  | "version"
  | "status"
  | "context"
  | "history"
  | "history.search"
  | "objects.query-example"
  | CliCommandName
  | "unknown"

type AtomicBashIntent =
  | {
      readonly kind: "sixb"
      readonly command: SixbCommandName
      /** Arguments after the recognized command path. Quotes have been removed. */
      readonly args: readonly string[]
    }
  | { readonly kind: "read-skill"; readonly skillName?: string; readonly reference?: string }
  /** Reading or editing the files of the Agent's memory. */
  | ({ readonly kind: "memory"; readonly access: "read" | "write" } & MemoryFile)
  | { readonly kind: "generic"; readonly command: string }

/** What the agent was trying to do, derived from the command string. */
export type BashIntent =
  | AtomicBashIntent
  | {
      readonly kind: "compound"
      /** The most meaningful segment, used only to present this work in product language. */
      readonly primary: AtomicBashIntent
      readonly stepCount: number
    }

/** Parsed bash output, with stdout JSON-decoded when it looks like JSON. */
export interface ParsedBashOutput {
  readonly ok: boolean
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
  readonly truncated: boolean
  /** The command was stopped at its timeout: its exit code is the signal's, not its verdict. */
  readonly timedOut: boolean
  /** Decoded stdout when it parsed as JSON, otherwise undefined. */
  readonly json: unknown
}

// --- Input/output coercion -------------------------------------------------

export function coerceBashInput(input: unknown): BashInput | null {
  if (!isRecord(input) || typeof input.command !== "string") return null
  return {
    command: input.command,
    cwd: typeof input.cwd === "string" ? input.cwd : undefined,
    timeoutMs: typeof input.timeoutMs === "number" ? input.timeoutMs : undefined,
  }
}

export function coerceBashOutput(output: unknown): ParsedBashOutput | null {
  if (!isRecord(output)) return null
  const stdout = typeof output.stdout === "string" ? output.stdout : ""
  const timedOut = output.timedOut === true
  const rawStderr = typeof output.stderr === "string" ? output.stderr : ""
  // The line the bash tool adds for the model (how long it had, how to ask for more) is not for
  // people: the step's line says it in their words.
  const stderr = timedOut ? rawStderr.replace(/(^|\n)\[SixbAgent\] [^\n]*$/, "") : rawStderr
  const exitCode = typeof output.exitCode === "number" ? output.exitCode : 0
  return {
    ok: exitCode === 0 && !timedOut,
    exitCode,
    stdout,
    stderr,
    durationMs: typeof output.durationMs === "number" ? output.durationMs : 0,
    truncated: output.stdoutTruncated === true || output.stderrTruncated === true,
    timedOut,
    json: exitCode === 0 && !timedOut ? tryParseJson(stdout) : undefined,
  }
}

/** How long a command had, as the bash tool gives it: 2 minutes unless it asked, 10 at most. */
export function commandTimeout(input: BashInput | null): string {
  const asked = input?.timeoutMs
  const ms =
    asked !== undefined && Number.isFinite(asked) && asked > 0
      ? Math.min(Math.floor(asked), 10 * 60_000)
      : 2 * 60_000
  if (ms % 60_000 === 0) return `${ms / 60_000} min`
  return ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`
}

// --- Command classification ------------------------------------------------

export function classifyCommand(command: string): BashIntent {
  const segments = lexShellCommand(command) ?? sixbStepsAroundHeredocs(command)
  if (!segments)
    return classifyMemoryCommand(command) ?? { kind: "generic", command: command.trim() }
  if (segments.length > 1) {
    const paged = pagedHistoryCommand(segments)
    if (paged) return paged

    return {
      kind: "compound",
      primary: selectCompoundPrimary(segments),
      stepCount: segments.length,
    }
  }
  return classifyAtomicCommand(segments[0])
}

/**
 * `sixb threads messages|search …` (or `sixb history …` in older threads) piped only into `head` or
 * `tail`, as models often run it: the same command, its text output cut short. Its view reads that
 * text line by line, so it shows as the command itself.
 */
const PAGED_TEXT_COMMANDS: ReadonlySet<SixbCommandName> = new Set([
  "history",
  "history.search",
  "threads.messages",
  "threads.search",
])

function pagedHistoryCommand(segments: readonly ShellSegment[]): AtomicBashIntent | null {
  const [first, ...pagers] = segments
  const intent = classifyAtomicCommand(first)
  if (intent.kind !== "sixb" || !PAGED_TEXT_COMMANDS.has(intent.command)) return null

  const onlyPaged = pagers.every(
    (segment) =>
      segment.operatorBefore === "|" &&
      ["head", "tail"].includes(executableName(segment.tokens[0]) ?? "")
  )
  return onlyPaged ? intent : null
}

/**
 * The steps of a script that writes a file with a heredoc and then runs `sixb`, such as an edit to
 * memory followed by its save; any other heredoc stays opaque.
 */
function sixbStepsAroundHeredocs(command: string): readonly ShellSegment[] | null {
  const kept: string[] = []
  let delimiter: string | null = null
  for (const line of command.split(/\r?\n/)) {
    if (delimiter !== null) {
      if (line.trim() === delimiter) delimiter = null
      continue
    }
    const heredoc = line.match(/<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1/)
    delimiter = heredoc?.[2] ?? null
    kept.push(heredoc ? line.replace(heredoc[0], "") : line)
  }
  const segments = lexShellCommand(kept.join("\n"))
  const runsSixb = segments?.some((segment) => classifyAtomicCommand(segment).kind === "sixb")
  return segments && segments.length > 1 && runsSixb ? segments : null
}

function classifyAtomicCommand(segment: ShellSegment | undefined): AtomicBashIntent {
  if (!segment) return { kind: "generic", command: "" }
  const invocation = commandInvocation(segment.tokens)
  const sixb = classifySixbCommand(invocation)
  if (sixb) return sixb
  const skill = classifySkillRead(segment, invocation)
  if (skill) return skill
  const memory = classifyMemoryCommand(segment.command, segment)
  if (memory) return memory
  return { kind: "generic", command: segment.command }
}

function selectCompoundPrimary(segments: readonly ShellSegment[]): AtomicBashIntent {
  const fallbackIndex = segments.findIndex((segment) => segment.operatorBefore === "||")
  const primaryBranch = fallbackIndex === -1 ? segments : segments.slice(0, fallbackIndex)
  const intents = primaryBranch.map((segment) => classifyAtomicCommand(segment))
  let selected = intents[0] ?? classifyAtomicCommand(segments[0])
  let selectedPriority = compoundIntentPriority(selected)

  for (const intent of intents.slice(1)) {
    const priority = compoundIntentPriority(intent)
    // Prefer the final operation when two segments are equally meaningful.
    if (priority >= selectedPriority) {
      selected = intent
      selectedPriority = priority
    }
  }
  return selected
}

function compoundIntentPriority(intent: AtomicBashIntent): number {
  // What a command publishes is what its other steps were for.
  if (intent.kind === "sixb" && intent.command === "artifacts.publish") return 4
  if (intent.kind === "sixb" || intent.kind === "read-skill" || intent.kind === "memory") return 3
  const category = genericCommandCategory(intent.command)
  if (category.kind === "unknown") return isShellPlumbing(intent.command) ? -1 : 0
  if (
    category.kind === "inspect-files" ||
    category.kind === "workspace-location" ||
    category.kind === "read-file"
  ) {
    return 1
  }
  return 2
}

function isShellPlumbing(command: string): boolean {
  const executable = directCommandExecutable(command)
  return Boolean(
    executable &&
      ["cd", "export", "set", "unset", "source", ".", "env", "jq", "true", "false"].includes(
        executable
      )
  )
}

function classifySixbCommand(
  tokens: readonly string[]
): Extract<BashIntent, { kind: "sixb" }> | null {
  if (executableName(tokens[0]) !== "sixb") return null

  const cliArgs = tokens.slice(1)
  if (cliArgs.length === 0 || isHelpToken(cliArgs[0])) {
    return { kind: "sixb", command: "help", args: [] }
  }
  if (isHelpToken(cliArgs[1])) return { kind: "sixb", command: "help", args: [cliArgs[0]] }
  if (isHelpToken(cliArgs[2])) {
    return { kind: "sixb", command: "help", args: cliArgs.slice(0, 2) }
  }
  if (cliArgs[0] === "version" || cliArgs[0] === "--version") {
    return { kind: "sixb", command: "version", args: cliArgs.slice(1) }
  }
  // `doctor` is what `status` was called before; older threads still show it.
  if (cliArgs[0] === "status" || cliArgs[0] === "doctor") {
    return { kind: "sixb", command: "status", args: cliArgs.slice(1) }
  }
  if (cliArgs[0] === "context") {
    return { kind: "sixb", command: "context", args: cliArgs.slice(1) }
  }
  if (cliArgs[0] === "history") {
    return cliArgs[1] === "search"
      ? { kind: "sixb", command: "history.search", args: cliArgs.slice(2) }
      : { kind: "sixb", command: "history", args: cliArgs.slice(1) }
  }

  const [group, operation, ...args] = cliArgs
  if (!group || !operation) {
    return { kind: "sixb", command: "help", args: group ? [group] : [] }
  }
  if (!isCliGroup(group) || !isCliOperation(group, operation)) {
    return { kind: "sixb", command: "unknown", args: cliArgs }
  }
  if (group === "objects" && operation === "query" && optionValue(args, "--example")) {
    return { kind: "sixb", command: "objects.query-example", args }
  }
  return { kind: "sixb", command: `${group}.${operation}` as CliCommandName, args }
}

function isHelpToken(value: string | undefined): boolean {
  return value === "--help" || value === "-h" || value === "help"
}

function isCliGroup(value: string): value is CliGroup {
  return Object.hasOwn(CLI_COMMANDS, value)
}

function isCliOperation<Group extends CliGroup>(
  group: Group,
  value: string
): value is (typeof CLI_COMMANDS)[Group][number] {
  return (CLI_COMMANDS[group] as readonly string[]).includes(value)
}

/** Commands that change the files they name. */
const FILE_WRITING_COMMANDS = new Set(["apply_patch", "rm", "mv", "cp", "tee", "touch", "mkdir"])

/**
 * A command that works on the memory files: an edit when it writes to one or runs a command that
 * changes files, a read otherwise. An opaque command, such as a heredoc, has no `segment`.
 */
function classifyMemoryCommand(
  command: string,
  segment?: ShellSegment
): Extract<AtomicBashIntent, { kind: "memory" }> | null {
  if (!mentionsMemory(command)) return null
  const firstLine = command.trim().split(/\r?\n/, 1)[0] ?? ""
  const invocation = commandInvocation(segment?.tokens ?? [])
  const executable = executableName(invocation[0]) ?? leadingExecutable(firstLine)
  const redirect = segment
    ? segment.outputRedirects?.find(mentionsMemory)
    : firstLine.match(/>{1,2}\s*(\S+)/)?.[1]
  const writes =
    (redirect !== undefined && mentionsMemory(redirect)) ||
    FILE_WRITING_COMMANDS.has(executable ?? "") ||
    ((executable === "sed" || executable === "perl") &&
      (invocation.some((token) => token.startsWith("-i")) || /\s-i/.test(firstLine)))
  const file = memoryFile(writes && redirect && mentionsMemory(redirect) ? redirect : command)
  return {
    kind: "memory",
    access: writes ? "write" : "read",
    repo: file?.repo ?? "user",
    path: file?.path ?? "",
  }
}

const SKILL_READ_COMMANDS = new Set(["cat", "less", "bat", "head", "tail", "sed", "nl"])

function classifySkillRead(
  segment: ShellSegment,
  invocation: readonly string[]
): Extract<AtomicBashIntent, { kind: "read-skill" }> | null {
  const looksLikeRead = SKILL_READ_COMMANDS.has(executableName(invocation[0]) ?? "")
  const command = segment.command
  const touchesSkill =
    command.includes("SKILL.md") ||
    command.includes("/skills/") ||
    command.includes("SIXB_SKILLS_DIR") ||
    command.includes("/references/")
  if (!looksLikeRead || !touchesSkill) return null

  const skillName = command.match(/(?:skills|SKILLS_DIR)\/([A-Za-z0-9._-]+)/)?.[1]
  const reference = command.match(/references\/([A-Za-z0-9._-]+)/)?.[1]
  return { kind: "read-skill", skillName, reference }
}

// --- Earlier conversations --------------------------------------------------

/** A conversation `sixb threads search` found, as the chat lists it. */
export interface FoundConversation {
  readonly id: string
  readonly title?: string
  /** When it was last written in, or started. */
  readonly at?: string
  readonly shared: boolean
  /** What was asked in its closest turn. */
  readonly asked?: string
}

/**
 * The conversations a search printed, read from the text the Agent reads: a `── <id> · <title>`
 * line for each, then its dates, then its turns. Null when the text is not such a listing, an
 * empty list when nothing matched.
 */
export function foundConversations(stdout: string): readonly FoundConversation[] | null {
  const lines = stdout.split(/\r?\n/)
  if (lines[0]?.startsWith("No earlier conversation matches")) return []

  const found: FoundConversation[] = []
  for (const [index, line] of lines.entries()) {
    const heading = /^── (\S+) · (.+)$/.exec(line)
    if (!heading?.[1] || !heading[2]) continue

    const dates = lines[index + 1] ?? ""
    const at = /last message (\S+)/.exec(dates)?.[1] ?? /^started (\S+)/.exec(dates)?.[1]
    const title = quotedTitle(heading[2])
    const asked = askedIn(/^ {2}#\d+ · \S+ · (.+)$/.exec(lines[index + 2] ?? "")?.[1])

    found.push({
      id: heading[1],
      ...(title ? { title } : {}),
      ...(at ? { at } : {}),
      shared: /(?:^| · )shared$/.test(dates),
      ...(asked ? { asked } : {}),
    })
  }
  return found.length > 0 ? found : null
}

function quotedTitle(value: string): string | undefined {
  if (!value.startsWith('"')) return undefined
  try {
    const title = JSON.parse(value)
    return typeof title === "string" && title.trim() ? title : undefined
  } catch {
    return undefined
  }
}

/** The request of a turn's excerpt, `Request: … Answer: … Published: …`. */
function askedIn(excerpt: string | undefined): string | undefined {
  const request = excerpt?.match(/^Request: (.*?)(?: (?:Answer|Published): .*)?$/)?.[1]?.trim()
  return request || undefined
}

// --- Friendly description --------------------------------------------------

export type BashIcon =
  | "ontology"
  | "objects"
  | "object"
  | "count"
  | "facets"
  | "telemetry"
  | "actions"
  | "project"
  | "skill"
  | "artifact"
  | "image"
  | "audio"
  | "transcript"
  | "conversations"
  | "model"
  | "memory"
  | "terminal"

interface BashDescription {
  readonly icon: BashIcon
  /** Past-tense headline once the command has run, e.g. "Explored the ontology". */
  readonly title: string
  /** Present-progressive headline while running, e.g. "Exploring the ontology". */
  readonly runningTitle: string
  /** Optional secondary line derived from the result, e.g. "8 object types". */
  readonly detail?: string
  /** What the result says the reader should know, under the headline: a refusal, or warnings. */
  readonly notes?: readonly string[]
}

/** A past-tense and a progressive headline, as the catalogs pair them. */
interface Headline<TArgs extends unknown[] = []> {
  readonly title: string | ((...args: TArgs) => string)
  readonly running: string | ((...args: TArgs) => string)
}

export function describeBash(
  intent: BashIntent,
  parsed: ParsedBashOutput | null,
  messages: AgentMessages = en
): BashDescription {
  const m = messages.bash
  if (intent.kind === "compound") {
    const primary = describeBash(intent.primary, parsed, messages)
    if (primary.runningTitle !== m.command.running) return primary
    return icon("terminal", m.steps, intent.stepCount)
  }
  if (intent.kind === "sixb") return describeSixb(intent, parsed, messages)
  if (intent.kind === "read-skill") {
    if (intent.reference) return icon("skill", m.skillReference, referenceTitle(intent.reference))
    if (intent.skillName) {
      return icon("skill", m.skillGuide, humanize(intent.skillName.replace(/^sixb-/, "")))
    }
    return icon("skill", m.skill)
  }
  if (intent.kind === "memory") {
    return withDetail(
      icon(
        "memory",
        intent.access === "write" ? m.memoryEdit : m.memoryRead,
        intent.repo === "project"
      ),
      memoryFileLabel(intent.path)
    )
  }
  return describeGenericCommand(intent.command, m)
}

type GenericCommandCategory =
  | { readonly kind: "write-file"; readonly fileKind: WrittenFileKind }
  | {
      readonly kind:
        | "edit-files"
        | "search-files"
        | "run-tests"
        | "create-folder"
        | "copy-files"
        | "move-files"
        | "inspect-files"
        | "workspace-location"
        | "read-file"
        | "unknown"
    }

function describeGenericCommand(command: string, m: AgentMessages["bash"]): BashDescription {
  const category = genericCommandCategory(command)
  switch (category.kind) {
    case "write-file":
      return icon("terminal", m.writeFile, m.fileKinds[category.fileKind])
    case "edit-files":
      return icon("terminal", m.editFiles)
    case "search-files":
      return icon("terminal", m.searchFiles)
    case "run-tests":
      return icon("terminal", m.runTests)
    case "create-folder":
      return icon("terminal", m.createFolder)
    case "copy-files":
      return icon("terminal", m.copyFiles)
    case "move-files":
      return icon("terminal", m.moveFiles)
    case "inspect-files":
      return icon("terminal", m.inspectFiles)
    case "workspace-location":
      return icon("terminal", m.workspaceLocation)
    case "read-file":
      return icon("terminal", m.readFile)
    default:
      return icon("terminal", m.command)
  }
}

function genericCommandCategory(command: string): GenericCommandCategory {
  const firstLine = command.trim().split(/\r?\n/, 1)[0]?.trim() ?? ""
  const segment = directCommandSegment(command)
  const invocation = commandInvocation(segment?.tokens ?? [])
  const fileKind = writtenFileKind(command, firstLine, segment, invocation)
  if (fileKind) return { kind: "write-file", fileKind }
  const executable = executableName(invocation[0]) ?? leadingExecutable(firstLine)
  if (executable === "apply_patch") return { kind: "edit-files" }
  if (executable === "rg" || executable === "grep") return { kind: "search-files" }
  if (executable === "bun" && invocation[1] === "test") return { kind: "run-tests" }
  if (executable === "mkdir") return { kind: "create-folder" }
  if (executable === "cp") return { kind: "copy-files" }
  if (executable === "mv") return { kind: "move-files" }
  if (executable === "ls" || executable === "find") return { kind: "inspect-files" }
  if (executable === "pwd") return { kind: "workspace-location" }
  if (executable === "head" && headReadsFile(invocation)) return { kind: "read-file" }
  return { kind: "unknown" }
}

function headReadsFile(tokens: readonly string[]): boolean {
  return tokens.slice(1).some((token) => !token.startsWith("-") && !/^\d+$/.test(token))
}

function directCommandSegment(command: string): ShellSegment | undefined {
  const segments = lexShellCommand(command)
  return segments?.length === 1 ? segments[0] : undefined
}

function directCommandExecutable(command: string): string | undefined {
  const invocation = commandInvocation(directCommandSegment(command)?.tokens ?? [])
  return executableName(invocation[0])
}

function leadingExecutable(firstLine: string): string | undefined {
  const match = firstLine.match(/^\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+)\s+)*([^\s;&|<>]+)/)
  return executableName(match?.[1])
}

type WrittenFileKind = keyof AgentMessages["bash"]["fileKinds"]

function writtenFileKind(
  command: string,
  firstLine: string,
  segment: ShellSegment | undefined,
  invocation: readonly string[]
): WrittenFileKind | null {
  const executable = executableName(invocation[0]) ?? leadingExecutable(firstLine)
  if (!executable || !["cat", "tee", "printf", "echo"].includes(executable)) return null

  const directTarget = segment?.outputRedirects?.at(-1)
  const heredocTarget = command.includes("<<")
    ? firstLine.match(/(?:^|\s)>{1,2}\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/)
    : null
  const target = (
    directTarget ??
    heredocTarget?.[1] ??
    heredocTarget?.[2] ??
    heredocTarget?.[3] ??
    ""
  ).toLowerCase()
  if (!target) return null
  if (/<!doctype\s+html|<html(?:\s|>)/i.test(command) || /\.html?$/.test(target)) {
    return "html"
  }
  if (/\.json$/.test(target)) return "json"
  if (/\.(?:md|mdx)$/.test(target)) return "markdown"
  if (/\.(?:csv|tsv)$/.test(target)) return "data"
  return "file"
}

/** A stable one-line command preview. Multiline payloads stay folded behind the raw disclosure. */
export function commandPreview(command: string, max = 96, messages: AgentMessages = en): string {
  const lines = command.trim().split(/\r?\n/)
  const firstLine = truncateEnd(lines[0]?.trim() ?? "", max)
  if (lines.length <= 1) return firstLine
  return `${firstLine}\n${messages.bash.moreLines(lines.length - 1)}`
}

function describeSixb(
  intent: Extract<BashIntent, { kind: "sixb" }>,
  parsed: ParsedBashOutput | null,
  messages: AgentMessages
): BashDescription {
  const m = messages.bash
  const counts = m.counts
  const type = commandObjectType(intent, parsed)
  switch (intent.command) {
    case "help":
      return icon("skill", m.help, m.helpSubjects[helpSubject(intent.args)])
    case "version":
      return icon("terminal", m.version)
    case "status":
      return icon("terminal", m.doctor)
    case "context":
      return icon("project", m.runContext)
    // `history` is the command older conversations ran; `threads messages` the one they run now.
    case "history":
      return conversationRead(
        m,
        positionals(intent.args)[0],
        intent.args.some((arg) => arg === "--thread" || arg.startsWith("--thread="))
      )
    case "threads.messages":
      return conversationRead(
        m,
        optionValue(intent.args, "--seq"),
        positionals(intent.args).length > 0
      )
    case "history.search":
    case "threads.search": {
      const query = positionals(intent.args).join(" ").trim()
      return withDetail(
        icon("conversations", m.historySearch),
        query ? m.historyQuery(truncateEnd(query, 80)) : undefined
      )
    }
    case "ontology.list":
      return withDetail(
        icon("ontology", m.ontology),
        count(arrayLength(parsed?.json), counts.objectTypes)
      )
    case "ontology.get":
      return icon("ontology", m.objectType, humanize(intent.args[0]))
    case "objects.inspect":
      return withDetail(
        icon("object", m.inspectObject, intent.args[1] ?? ""),
        graphDetail(parsed?.json, counts)
      )
    case "objects.list":
    case "objects.get":
    case "objects.search":
    case "objects.query": {
      const n = objectCount(parsed?.json)
      const label = humanize(type)
      return {
        icon: "objects",
        title: n === null ? m.queriedObjects : m.foundObjects(n, label),
        runningTitle: m.lookingUp(label),
      }
    }
    case "objects.query-example":
      return icon("skill", m.queryExample)
    case "objects.count": {
      const value = numberField(parsed?.json, "count")
      return withDetail(
        icon("count", m.countObjects, humanize(type)),
        value === null ? undefined : m.number(value)
      )
    }
    case "objects.exists": {
      const value = boolField(parsed?.json, "exists")
      return withDetail(icon("count", m.exists), value === null ? undefined : value ? m.yes : m.no)
    }
    case "objects.facets":
      return icon("facets", m.facets)
    case "objects.links":
      return withDetail(
        icon("objects", m.links, intent.args[1] ?? ""),
        count(nestedArrayLength(parsed?.json, "links"), counts.links)
      )
    case "telemetry.latest":
      return withDetail(
        icon("telemetry", m.latestTelemetry, humanize(intent.args[2])),
        latestReading(parsed?.json, m)
      )
    case "telemetry.history":
      return withDetail(
        icon("telemetry", m.telemetryHistory, humanize(intent.args[2])),
        count(arrayLength(parsed?.json), counts.points)
      )
    case "telemetry.query":
      return withDetail(
        icon("telemetry", m.telemetryQuery),
        count(seriesCount(parsed?.json), counts.series)
      )
    case "actions.list":
      return withDetail(
        icon("actions", m.listActions),
        count(arrayLength(parsed?.json), counts.actions)
      )
    case "actions.get":
      return icon("actions", m.inspectAction, humanize(intent.args[0]))
    case "actions.request": {
      // The request answers with the finished run, so it reads like `action-runs get`.
      const run = actionRunInfo(parsed?.json)
      const action = humanize(intent.args[0])
      return withDetail(
        {
          icon: "actions",
          title: run.status ? actionRunTitle(run, m) : m.requestAction.title(action),
          runningTitle: m.requestAction.running(action),
        },
        actionRunDetail(run, m)
      )
    }
    case "action-runs.get": {
      const run = actionRunInfo(parsed?.json)
      return {
        icon: "actions",
        title: actionRunTitle(run, m),
        runningTitle: m.actionRun.checking,
        detail: actionRunDetail(run, m),
      }
    }
    case "action-runs.list":
      return withDetail(
        icon("actions", m.listActionRuns),
        count(arrayLength(parsed?.json), counts.runs)
      )
    case "workflows.list":
      return withDetail(
        icon("actions", m.listWorkflows),
        count(arrayLength(parsed?.json), counts.workflows)
      )
    case "workflows.get":
      return icon("actions", m.inspectWorkflow, humanize(intent.args[0]))
    case "workflows.start":
      return withDetail(
        icon("actions", m.startWorkflow, humanize(intent.args[0])),
        runOutcome(parsed?.json, m)
      )
    case "workflow-runs.list":
      return withDetail(
        icon("actions", m.listWorkflowRuns),
        count(arrayLength(parsed?.json), counts.runs)
      )
    case "workflow-runs.get":
      return withDetail(icon("actions", m.workflowRun), runStatus(detailRun(parsed?.json), m))
    case "datasets.list":
      return icon("objects", m.listDatasets)
    case "datasets.get":
      return icon("objects", m.inspectDataset, humanize(positionals(intent.args)[0]))
    case "datasets.versions":
      return icon("objects", m.datasetVersions, humanize(positionals(intent.args)[0]))
    case "datasets.rows":
      return icon("objects", m.datasetRows, humanize(positionals(intent.args)[0]))
    case "syncs.list":
      return icon("actions", m.listSyncs)
    case "syncs.get":
      return icon("actions", m.inspectSync, humanize(positionals(intent.args)[0]))
    case "sync-runs.list":
      return icon("actions", m.listSyncRuns)
    case "pipelines.list":
      return icon("actions", m.listPipelines)
    case "pipelines.get":
      return icon("actions", m.inspectPipeline, humanize(positionals(intent.args)[0]))
    case "pipeline-runs.list":
      return icon("actions", m.listPipelineRuns)
    case "pipeline-runs.get":
      return withDetail(icon("actions", m.pipelineRun), runStatus(detailRun(parsed?.json), m))
    case "files.upload":
      return withDetail(icon("object", m.upload), filePath(parsed?.json))
    case "files.download":
      return withDetail(icon("object", m.download), filePath(parsed?.json))
    case "artifacts.publish":
      return describePublish(intent.args, parsed, messages.artifacts)
    case "artifacts.pull": {
      const title = isRecord(parsed?.json) ? String(parsed.json.title ?? "") : ""
      const { opened, openFailed, opening } = messages.artifacts
      return {
        icon: "object",
        title: (parsed?.ok === false ? openFailed : opened)(title),
        runningTitle: opening(""),
      }
    }
    case "artifacts.check":
      return icon("artifact", m.checkArtifact)
    case "artifacts.list":
    case "artifacts.get":
    case "artifacts.version":
    case "artifacts.parts":
      return icon("object", m.lookUpArtifacts)
    case "models.list":
    case "models.get":
      return icon("model", m.models)
    case "models.text":
      return icon("model", m.askModel)
    case "models.image": {
      const media = modelMedia(intent, parsed)
      if (media?.kind !== "image") return icon("image", m.makeImage, 1)
      return media.sources.length > 0
        ? icon("image", m.editImage, media.count)
        : icon("image", m.makeImage, media.count)
    }
    case "models.speech":
      return icon("audio", m.makeSpeech)
    case "models.transcribe":
      return withDetail(icon("transcript", m.transcribe), baseName(intent.args[0]))
    case "models.calls":
      return icon("image", m.reopenCall)
    case "project.show":
      return icon("project", m.project)
    case "api.get":
    case "api.post":
      return withDetail(icon("terminal", m.api), intent.args[0])
    case "memory.save": {
      // A save another conversation got ahead of leaves their version to merge, then saves again.
      const project = memorySaveRepo(intent.args) === "project"
      const conflicts = parsed && !parsed.ok ? memoryConflictPaths(parsed.stdout) : []
      if (conflicts.length > 0) {
        const names = conflicts.flatMap((path) => memoryFileLabel(path) ?? [])
        return withDetail(icon("memory", m.memoryConflict, project), names.join(", ") || undefined)
      }
      // Saving nothing new only brings the Agent's copy up to date, as a pull does.
      if (parsed?.ok && !boolField(parsed.json, "saved")) return icon("memory", m.memoryPull)
      return withDetail(
        icon("memory", parsed && !parsed.ok ? m.memorySaveFailed : m.memorySave, project),
        memorySaveMessage(intent.args)
      )
    }
    case "memory.get":
    case "memory.pull":
      return icon("memory", m.memoryPull)
    default:
      return withDetail(icon("terminal", m.sixbCommand), truncateMiddle(intent.args.join(" "), 64))
  }
}

/**
 * A publish by what it says it published: also one that timed out checking it. One that says
 * neither that it published nor that it was refused, its output kept elsewhere, only ran: however
 * the call ended, which may be the word of another command in it.
 */
function describePublish(
  args: readonly string[],
  parsed: ParsedBashOutput | null,
  m: AgentMessages["artifacts"]
): BashDescription {
  const output = parsed ? `${parsed.stdout}\n${parsed.stderr}` : ""
  const { published, warnings, refusal } = printedPublishes(output)
  const titles = [...new Set(published.map(({ title }) => title))].join(", ")
  const named = titles || (optionValue(args, "--title") ?? "")
  const running = m.publishing(named)
  if (published.length > 0) {
    const created = published.some((artifact) => artifact.created)
    const title = (created ? m.published : m.updated)(named)
    const notes = refusal === undefined ? warnings : [...warnings, refusal]
    return { icon: "artifact", title, runningTitle: running, notes }
  }

  return refusal === undefined
    ? { icon: "artifact", title: m.publishRan(named), runningTitle: running }
    : {
        icon: "artifact",
        title: m.publishFailed(named),
        runningTitle: running,
        notes: [refusal],
      }
}

/** A `sixb artifacts publish` or `pull` a bash call runs. */
export interface ArtifactCommand {
  readonly operation: "publish" | "pull"
  /** The name of the folder or file it works on: its path is relative to wherever the call ran. */
  readonly target: string
  /** The artifact a pull names. */
  readonly artifactId: string
  /** The title a publish gives. */
  readonly title: string
}

export function artifactCommand(tool: NormalizedTool): ArtifactCommand | null {
  if (tool.toolName !== "bash") return null
  const intent = classifyCommand(coerceBashInput(tool.input)?.command ?? "")
  const run = intent.kind === "compound" ? intent.primary : intent
  if (run.kind !== "sixb") return null

  const flags = new Set(["--no-check", "--discard"])
  const [first = "", second = ""] = positionals(run.args.filter((arg) => !flags.has(arg)))
  if (run.command === "artifacts.pull") {
    return { operation: "pull", target: baseName(second), artifactId: first, title: "" }
  }
  if (run.command !== "artifacts.publish") return null
  const title = optionValue(run.args, "--title") ?? ""
  return { operation: "publish", target: baseName(first), artifactId: "", title }
}

/** The files a rejected memory save reports another conversation changed first. */
function memoryConflictPaths(stdout: string): string[] {
  const result = tryParseJson(stdout)
  if (!isRecord(result) || !Array.isArray(result.conflicts)) return []
  return result.conflicts.flatMap((conflict) =>
    isRecord(conflict) && typeof conflict.path === "string" ? [conflict.path] : []
  )
}

/** One save of a turn: the repo, and what the save says the agent remembered. */
export interface SavedMemory {
  readonly repo: "user" | "project"
  readonly message: string
}

/** What each memory save of a turn remembered, once each, in order. */
export function savedMemories(parts: readonly NormalizedPart[]): SavedMemory[] {
  const saves = parts.flatMap((part): SavedMemory[] => {
    if (part.kind !== "tool" || part.tool.toolName !== "bash") return []
    if (part.tool.state !== "output-available") return []
    const intent = classifyCommand(coerceBashInput(part.tool.input)?.command ?? "")
    const save = intent.kind === "compound" ? intent.primary : intent
    if (save.kind !== "sixb" || save.command !== "memory.save") return []
    const output = coerceBashOutput(part.tool.output)
    const message = memorySaveMessage(save.args)
    if (!output?.ok || !boolField(output.json, "saved") || !message) return []
    return [{ repo: memorySaveRepo(save.args), message }]
  })
  return saves.filter(
    (save, index) =>
      saves.findIndex((other) => other.repo === save.repo && other.message === save.message) ===
      index
  )
}

/** The repo `sixb memory save <repo> -m <message>` names. */
function memorySaveRepo(args: readonly string[]): "user" | "project" {
  const repo = args.find(
    (arg, index) =>
      !arg.startsWith("-") && args[index - 1] !== "-m" && args[index - 1] !== "--message"
  )
  return repo === "project" ? "project" : "user"
}

function memorySaveMessage(args: readonly string[]): string | undefined {
  return (optionValue(args, "-m") ?? optionValue(args, "--message"))?.trim() || undefined
}

function helpSubject(args: readonly string[]): keyof AgentMessages["bash"]["helpSubjects"] {
  const group = args.find((value) => !value.startsWith("-"))
  switch (group) {
    case "objects":
    case "ontology":
    case "telemetry":
    case "actions":
    case "workflows":
    case "files":
    case "project":
      return group
    default:
      return "other"
  }
}

function referenceTitle(reference: string): string {
  return humanize(reference.replace(/\.md$/, "").replace(/-/g, " "))
}

// --- Small helpers ---------------------------------------------------------

/**
 * Reading a conversation: this one's history, or `earlier`, another of the user's conversations that
 * a search found.
 */
function conversationRead(
  m: AgentMessages["bash"],
  seq: string | undefined,
  earlier: boolean
): BashDescription {
  if (earlier) {
    return seq
      ? icon("transcript", m.earlierMessage, seq)
      : icon("transcript", m.earlierConversation)
  }
  return seq ? icon("transcript", m.historyMessage, seq) : icon("transcript", m.history)
}

/** Resolve a catalog headline, passing `args` to its functions. */
function icon<TArgs extends unknown[]>(
  iconName: BashIcon,
  headline: Headline<TArgs>,
  ...args: TArgs
): BashDescription {
  const text = (value: Headline<TArgs>["title"]) =>
    typeof value === "string" ? value : value(...args)
  return { icon: iconName, title: text(headline.title), runningTitle: text(headline.running) }
}

function withDetail(description: BashDescription, detail: string | undefined): BashDescription {
  return detail === undefined ? description : { ...description, detail }
}

function count(n: number | null, format: (n: number) => string): string | undefined {
  return n === null ? undefined : format(n)
}

/** camelCase / PascalCase / kebab / snake → space-separated lowercase words. */
export function humanize(value: string | undefined): string {
  if (!value) return ""
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase()
}

function arrayLength(value: unknown): number | null {
  return Array.isArray(value) ? value.length : null
}

function nestedArrayLength(value: unknown, field: string): number | null {
  return isRecord(value) && Array.isArray(value[field]) ? value[field].length : null
}

function commandObjectType(
  intent: Extract<BashIntent, { kind: "sixb" }>,
  parsed: ParsedBashOutput | null
): string | undefined {
  if (intent.command === "objects.list") return optionValue(intent.args, "--type")
  if (intent.command === "objects.get" || intent.command === "objects.inspect") {
    return intent.args[0]
  }
  return findObjectTypeId(parsed?.json)
}

/** What a `sixb models` call takes and makes, as the chat shows it: its inputs and its output. */
export type ModelMedia =
  | {
      readonly kind: "image"
      readonly prompt: string
      /** Local files the agent started from, by name. */
      readonly sources: readonly string[]
      readonly count: number
      /** Width over height, from the requested size or aspect ratio; square when unknown. */
      readonly aspect: number
      readonly callId?: string
      /** Names of the files the command saved, in the call's order. */
      readonly files?: readonly string[]
    }
  | {
      readonly kind: "speech"
      readonly text: string
      readonly callId?: string
      readonly files?: readonly string[]
    }
  | {
      readonly kind: "transcript"
      readonly source: string
      readonly text?: string
      readonly callId?: string
    }
  | { readonly kind: "answer"; readonly prompt: string; readonly text?: string }

export function modelMedia(intent: BashIntent, parsed: ParsedBashOutput | null): ModelMedia | null {
  const call = intent.kind === "compound" ? intent.primary : intent
  if (call.kind !== "sixb") return null
  const output = isRecord(parsed?.json) ? parsed.json : {}
  const callId = typeof output.callId === "string" ? output.callId : undefined
  const text = typeof output.text === "string" ? output.text : undefined
  const files = Array.isArray(output.files)
    ? output.files.map((path) => (typeof path === "string" ? baseName(path) : ""))
    : []
  const [first = ""] = positionals(call.args)
  switch (call.command) {
    case "models.image": {
      const requested = Number(optionValue(call.args, "--n") ?? 1)
      return {
        kind: "image",
        prompt: first,
        sources: optionValues(call.args, "--image").map(baseName),
        count: files.length || (Number.isSafeInteger(requested) && requested > 0 ? requested : 1),
        aspect: requestedAspect(
          optionValue(call.args, "--size"),
          optionValue(call.args, "--aspect-ratio")
        ),
        ...(callId ? { callId } : {}),
        ...(files.length ? { files } : {}),
      }
    }
    case "models.speech":
      return {
        kind: "speech",
        text: first,
        ...(callId ? { callId } : {}),
        ...(files.length ? { files } : {}),
      }
    case "models.transcribe":
      return {
        kind: "transcript",
        source: baseName(first),
        ...(text === undefined ? {} : { text }),
        ...(callId ? { callId } : {}),
      }
    case "models.text":
      return { kind: "answer", prompt: first, ...(text === undefined ? {} : { text }) }
    default:
      return null
  }
}

/** Arguments that are not options or their values. */
function positionals(args: readonly string[]): string[] {
  const values: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    if (arg.startsWith("--")) {
      if (!arg.includes("=")) index += 1
      continue
    }
    values.push(arg)
  }
  return values
}

function optionValues(args: readonly string[], option: string): string[] {
  return args.flatMap((arg, index) => (arg === option && args[index + 1] ? [args[index + 1]!] : []))
}

function requestedAspect(size: string | undefined, ratio: string | undefined): number {
  const [width, height] = (ratio ?? size ?? "").split(/[x:]/).map(Number)
  return width && height && width > 0 && height > 0 ? width / height : 1
}

function baseName(path: string | undefined): string {
  return path?.split("/").filter(Boolean).at(-1) ?? ""
}

function optionValue(args: readonly string[], option: string): string | undefined {
  const index = args.indexOf(option)
  return index === -1 ? undefined : args[index + 1]
}

function graphDetail(value: unknown, counts: AgentMessages["bash"]["counts"]): string | undefined {
  if (!isRecord(value) || !isRecord(value.graph)) return undefined
  const objectCount = numberField(value.graph, "objectCount")
  const linkCount = numberField(value.graph, "linkCount")
  const parts = [count(objectCount, counts.objects), count(linkCount, counts.links)].filter(Boolean)
  return parts.join(" · ") || undefined
}

/** A single latest telemetry point's value, e.g. "1,240 rpm". */
function latestReading(value: unknown, m: AgentMessages["bash"]): string | undefined {
  if (!isRecord(value)) return undefined
  const reading = value.value
  const text =
    typeof reading === "number"
      ? m.number(reading)
      : typeof reading === "string" || typeof reading === "boolean"
        ? String(reading)
        : undefined
  if (text === undefined) return undefined
  return typeof value.unit === "string" ? `${text} ${value.unit}` : text
}

function seriesCount(value: unknown): number | null {
  return isRecord(value) && Array.isArray(value.series) ? value.series.length : null
}

function runOutcome(value: unknown, m: AgentMessages["bash"]): string | undefined {
  if (!isRecord(value)) return undefined
  if (typeof value.runId === "string" || typeof value.id === "string") return m.queued
  return runStatus(value, m)
}

/** A run status in words; statuses Sixb does not know yet are shown as they are. */
/** A run's detail answers `{ run, steps }` or `{ run, nodes }`: its status is the run's. */
function detailRun(value: unknown): unknown {
  return isRecord(value) && isRecord(value.run) ? value.run : value
}

export function runStatus(value: unknown, m: AgentMessages["bash"] = en.bash): string | undefined {
  if (!isRecord(value) || typeof value.status !== "string") return undefined
  return Object.hasOwn(m.statuses, value.status)
    ? m.statuses[value.status as keyof typeof m.statuses]
    : humanize(value.status)
}

function filePath(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  for (const field of ["output", "logicalPath", "path"]) {
    if (typeof value[field] === "string") return value[field]
  }
  return undefined
}

/** An Action run is recorded once, when it ends. */
type ActionRunStatus = "succeeded" | "failed"

interface ActionRunInfo {
  readonly actionId?: string
  readonly status?: ActionRunStatus
  readonly subjectLabel?: string
  /** On a branch, the run's writeback was simulated. */
  readonly simulated?: boolean
}

function actionRunInfo(value: unknown): ActionRunInfo {
  if (!isRecord(value)) return {}
  const status =
    value.status === "succeeded" || value.status === "failed" ? value.status : undefined
  const actionId = typeof value.actionId === "string" ? value.actionId : undefined
  return {
    actionId,
    status,
    subjectLabel: subjectLabel(value.subject),
    ...(simulatedWriteback(value) ? { simulated: true } : {}),
  }
}

/** A run whose writeback a branch simulated; never in production, where every writeback is real. */
export function simulatedWriteback(run: unknown): boolean {
  return isRecord(run) && isRecord(run.writeback) && run.writeback.status === "simulated"
}

/** "service case sc-1 · simulated writeback": what a run acted on, and that nothing left the branch. */
function actionRunDetail(run: ActionRunInfo, m: AgentMessages["bash"]): string | undefined {
  const simulated = run.simulated ? m.actionRun.simulatedWriteback : undefined
  return [run.subjectLabel, simulated].filter(Boolean).join(" · ") || undefined
}

/** "customer cust-001" for an object subject, otherwise undefined. */
export function subjectLabel(subject: unknown): string | undefined {
  if (!isRecord(subject) || subject.kind !== "object") return undefined
  const objectTypeId =
    typeof subject.objectTypeId === "string" ? humanize(subject.objectTypeId) : ""
  const primaryId = typeof subject.primaryId === "string" ? subject.primaryId : ""
  return [objectTypeId, primaryId].filter(Boolean).join(" ") || undefined
}

function actionRunTitle(run: ActionRunInfo, m: AgentMessages["bash"]): string {
  if (!run.status) return m.actionRun.checked
  return m.actionRun[run.status](humanize(run.actionId))
}

export function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value
}

/** Count of returned objects across both the list and query response envelopes. */
export function objectCount(value: unknown): number | null {
  if (Array.isArray(value)) return value.length
  if (isRecord(value) && Array.isArray(value.objects)) return value.objects.length
  return null
}

export function numberField(value: unknown, field: string): number | null {
  return isRecord(value) && typeof value[field] === "number" ? value[field] : null
}

function boolField(value: unknown, field: string): boolean | null {
  return isRecord(value) && typeof value[field] === "boolean" ? value[field] : null
}

/** Recursively find the first `objectTypeId` string in a query payload. */
function findObjectTypeId(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findObjectTypeId(item)
      if (found) return found
    }
    return undefined
  }
  if (isRecord(value)) {
    if (typeof value.objectTypeId === "string") return value.objectTypeId
    for (const key of Object.keys(value)) {
      const found = findObjectTypeId(value[key])
      if (found) return found
    }
  }
  return undefined
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    return undefined
  }
}

function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.ceil((max - 1) / 2)
  const tail = Math.floor((max - 1) / 2)
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`
}

function truncateEnd(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
