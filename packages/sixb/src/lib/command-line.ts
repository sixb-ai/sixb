/** `optional`: a flag alone, or a flag and its value, such as `--branch` or `--branch main`. */
type OptionKind = "boolean" | "string" | "optional"

export const CLI_OPTION_DEFINITIONS = {
  entry: {
    syntax: "--entry <path>",
    summary: "Entry file (default: sixb.config.ts)",
    kind: "string",
  },
  "no-migrate": {
    syntax: "--no-migrate",
    summary: "Start a role without migrating storage (or SIXB_SKIP_MIGRATION=1)",
    kind: "boolean",
  },
  port: { syntax: "--port <port>", summary: "HTTP port (default: 3000)", kind: "string" },
  host: {
    syntax: "--host <host>",
    summary: "Bind host (dev: 127.0.0.1, production roles: 0.0.0.0)",
    kind: "string",
  },
  "public-origin": {
    syntax: "--public-origin <origin>",
    summary: "Public origin where the web server is reached (or SIXB_PUBLIC_ORIGIN)",
    kind: "string",
  },
  "api-only": {
    syntax: "--api-only",
    summary: "Serve only the HTTP API and WebSockets, without the built app",
    kind: "boolean",
  },
  concurrency: {
    syntax: "--concurrency <value>",
    summary: "Jobs at once: a count for agents; for worker and dev, type=count for each type",
    kind: "string",
  },
  "subagent-concurrency": {
    syntax: "--subagent-concurrency <count>",
    summary: "Child agents the process runs at once (default: 4)",
    kind: "string",
  },
  "subagent-concurrency-per-run": {
    syntax: "--subagent-concurrency-per-run <count>",
    summary: "Child agents one Agent turn keeps at work at once (default: 4)",
    kind: "string",
  },
  branch: {
    syntax: "--branch [name]",
    summary: "Run on your own copy of production, for a git branch (default: the current one)",
    kind: "optional",
  },
  refresh: {
    syntax: "--refresh",
    summary: "With --branch: take a new copy of production, and discard what you wrote to yours",
    kind: "boolean",
  },
  desktop: {
    syntax: "--desktop",
    summary: "Also open the app in a desktop window",
    kind: "boolean",
  },
  "trusted-proxies": {
    syntax: "--trusted-proxies <ranges>",
    summary: "Proxies trusted for client addresses (default: private)",
    kind: "string",
  },
  profile: { syntax: "--profile <name>", summary: "Use a saved API profile", kind: "string" },
  "api-url": {
    syntax: "--api-url <url>",
    summary: "Use an API without a saved profile",
    kind: "string",
  },
  json: { syntax: "--json", summary: "Print JSON instead of formatted output", kind: "boolean" },
  "no-keep-awake": {
    syntax: "--no-keep-awake",
    summary: "Let the computer sleep while a turn runs",
    kind: "boolean",
  },
  forget: {
    syntax: "--forget <folder>",
    summary: "Stop running messages from the web in this folder",
    kind: "string",
  },
  yes: {
    syntax: "--yes",
    summary: "Go ahead without asking: allow the folders named, or run on the deployment",
    kind: "boolean",
  },
  "destroy-preview": {
    syntax: "--destroy-preview <branch>",
    summary: "Take a git branch's preview down, with its copy of production",
    kind: "string",
  },
  deployed: {
    syntax: "--deployed",
    summary: "Run on the deployment sixb.deploy.ts describes",
    kind: "boolean",
  },
  outdir: { syntax: "--outdir <path>", summary: "Build output directory", kind: "string" },
  ref: {
    syntax: "--ref <ref>",
    summary: "Branch, tag, or commit to deploy (default: HEAD)",
    kind: "string",
  },
  migrate: {
    syntax: "--migrate",
    summary: "Bring the storage schema up to date first, as a deploy does",
    kind: "boolean",
  },
  lake: {
    syntax: "--lake",
    summary: "Check the lake's dataset definitions too",
    kind: "boolean",
  },
  follow: { syntax: "--follow", summary: "Keep printing new log lines", kind: "boolean" },
  env: {
    syntax: "--env <dev|prod>",
    summary: "Environment (default for pull: dev)",
    kind: "string",
  },
  dev: {
    syntax: "--dev <file>",
    summary: "The file holding the current dev values",
    kind: "string",
  },
  preview: {
    syntax: "--preview <branch>",
    summary: "The preview of this git branch, rather than production",
    kind: "string",
  },
  prod: {
    syntax: "--prod <file>",
    summary: "The file holding the current prod values",
    kind: "string",
  },
  "token-file": {
    syntax: "--token-file <path>",
    summary: "Read the source's token from this file, as a server does",
    kind: "string",
  },
  force: {
    syntax: "--force",
    summary: "Replace a hand-written .env, losing what the source doesn't have",
    kind: "boolean",
  },
  tail: {
    syntax: "--tail <lines>",
    summary: "Recent log lines to print (default: 100)",
    kind: "string",
  },
  check: {
    syntax: "--check",
    summary: "Only report pending migrations, exiting with 3 when there are some",
    kind: "boolean",
  },
  "dry-run": {
    syntax: "--dry-run",
    summary: "Show what would change without changing it",
    kind: "boolean",
  },
  dataset: {
    syntax: "--dataset <id>",
    summary: "Show one dataset's rejected deliveries (default: every dataset)",
    kind: "string",
  },
  "keep-versions-for": {
    syntax: "--keep-versions-for <duration>",
    summary:
      "How long a replaced lake version stays readable (default: `lakeMaintenance`, at least 1h)",
    kind: "string",
  },
  "delete-files-after": {
    syntax: "--delete-files-after <duration>",
    summary: "How long unread lake files wait before deletion (default: `lakeMaintenance`)",
    kind: "string",
  },
} as const satisfies Record<string, { syntax: string; summary: string; kind: OptionKind }>

export type CliOptionName = keyof typeof CLI_OPTION_DEFINITIONS
export type LocalCommandId =
  | "connect"
  | "dev"
  | "serve:web"
  | "serve:orchestrator"
  | "serve:agents"
  | "serve:worker"
  | "check"
  | "run"
  | "typegen"
  | "build"
  | "desktop:build"
  | "desktop:release"
  | "desktop:status"
  | "db:migrate"
  | "db:prepare"
  | "lake:check"
  | "lake:cleanup"
  | "lake:rejected"
  | "deploy"
  | "deploy:status"
  | "deploy:logs"
  | "deploy:restart"
  | "deploy:start"
  | "deploy:stop"
  | "deploy:check"
  | "env:init"
  | "env:pull"
  | "env:set"
  | "env:status"

interface CommandNode {
  readonly name: string
  readonly summary: string
  readonly usage: string
  readonly id?: LocalCommandId
  readonly children?: readonly CommandNode[]
  readonly options?: readonly CliOptionName[]
  /** An option that means something else here than its own definition says, for the help. */
  readonly optionHelp?: Readonly<
    Partial<Record<CliOptionName, { readonly syntax: string; readonly summary: string }>>
  >
  readonly repeatable?: readonly CliOptionName[]
  readonly minimumPositionals?: number
  readonly maximumPositionals?: number
  /** Everything after the first positional is a positional too, passed on untouched. */
  readonly passthrough?: boolean
}

const commandTree: readonly CommandNode[] = [
  command("dev", "Run the project locally, restarting as you edit", {
    options: [
      "entry",
      "port",
      "host",
      "public-origin",
      "concurrency",
      "subagent-concurrency",
      "subagent-concurrency-per-run",
      "desktop",
      "branch",
      "refresh",
    ],
    repeatable: ["concurrency"],
  }),
  {
    name: "serve",
    summary: "Run production roles: web, orchestrator, agents, worker",
    usage: "sixb serve <web|orchestrator|agents|worker> [options]",
    children: [
      command("serve:web", "Start the production web server: app, API, docs, and event stream", {
        path: ["serve", "web"],
        options: [
          "entry",
          "no-migrate",
          "port",
          "host",
          "public-origin",
          "api-only",
          "trusted-proxies",
        ],
      }),
      command(
        "serve:orchestrator",
        "Start the production orchestrator: cron, event dispatch and upkeep",
        {
          path: ["serve", "orchestrator"],
          options: ["entry", "no-migrate"],
        }
      ),
      command("serve:agents", "Run agents: chats and workflow agent steps", {
        path: ["serve", "agents"],
        options: [
          "entry",
          "no-migrate",
          "public-origin",
          "concurrency",
          "subagent-concurrency",
          "subagent-concurrency-per-run",
        ],
      }),
      command("serve:worker", "Run all other background work, such as syncs and pipelines", {
        path: ["serve", "worker"],
        options: ["entry", "no-migrate", "public-origin", "concurrency"],
        repeatable: ["concurrency"],
      }),
    ],
  },
  command("connect", "Run messages from the web in folders on this computer", {
    usage: "sixb connect [folder...] [--yes] [--no-keep-awake] [--forget <folder>] [--json]",
    options: ["api-url", "profile", "yes", "no-keep-awake", "forget", "json"],
    maximumPositionals: Number.POSITIVE_INFINITY,
  }),
  command("check", "Validate project configuration and health", {
    options: ["entry", "migrate", "lake"],
  }),
  command("run", "Run a script against the project, here or in production", {
    usage: "sixb run [--deployed] [--yes] [--entry <path>] <script> [args...]",
    options: ["entry", "deployed", "yes"],
    minimumPositionals: 1,
    maximumPositionals: Number.POSITIVE_INFINITY,
    passthrough: true,
  }),
  command("typegen", "Generate the types of the ontology and user attributes", {
    options: ["entry"],
  }),
  command("build", "Build the runtime and the app for production", {
    options: ["entry", "outdir"],
  }),
  {
    name: "desktop",
    summary: "Ship the app as a desktop app",
    usage: "sixb desktop <build|release|status>",
    children: [
      command("desktop:build", "Package the deployed app as a desktop app for this machine", {
        path: ["desktop", "build"],
        options: ["public-origin"],
      }),
      command("desktop:release", "Build, sign and publish the desktop app for this system", {
        path: ["desktop", "release"],
        options: ["json"],
      }),
      command("desktop:status", "Show which desktop app version the deployment serves", {
        path: ["desktop", "status"],
        options: ["json"],
      }),
    ],
  },
  {
    name: "db",
    summary: "Manage runtime storage",
    usage: "sixb db <migrate|prepare>",
    children: [
      command(
        "db:prepare",
        "Prepare ontology query indexes and exact aggregates (may block writes)",
        {
          path: ["db", "prepare"],
          options: ["entry"],
        }
      ),
      command("db:migrate", "Run database migrations ahead of a role", {
        path: ["db", "migrate"],
        options: ["entry", "check"],
      }),
    ],
  },
  {
    name: "lake",
    summary: "Inspect and maintain lake storage",
    usage: "sixb lake <check|cleanup>",
    children: [
      command("lake:check", "Check lake dataset definitions for drift", {
        path: ["lake", "check"],
        options: ["entry"],
      }),
      command("lake:cleanup", "Clean up old lake snapshots and files", {
        path: ["lake", "cleanup"],
        options: ["entry", "dry-run", "keep-versions-for", "delete-files-after"],
      }),
      command("lake:rejected", "Show ingested deliveries refused after they were accepted", {
        path: ["lake", "rejected"],
        options: ["entry", "dataset"],
      }),
    ],
  },
  {
    ...command("deploy", "Deploy the project described in sixb.deploy.ts", {
      usage:
        "sixb deploy [--preview <branch> [--refresh] | --destroy-preview <branch>] [--dry-run] [--ref <ref>] [--json]",
      options: ["preview", "refresh", "destroy-preview", "dry-run", "ref", "json"],
      optionHelp: {
        preview: {
          syntax: "--preview <branch>",
          summary: "Deploy a git branch's preview, on its own copy of production's data",
        },
        refresh: {
          syntax: "--refresh",
          summary: "With --preview: take a new copy, which loses what was written to the last one",
        },
        ref: {
          syntax: "--ref <ref>",
          summary: "Branch, tag, or commit to deploy (default: HEAD, or the preview's branch)",
        },
      },
    }),
    children: [
      command("deploy:check", "Check what stands between you and a working deploy", {
        path: ["deploy", "check"],
        options: ["json"],
      }),
      command("deploy:status", "Show what the deployment runs, and which commit", {
        path: ["deploy", "status"],
        usage: "sixb deploy status [--preview <branch>] [--json]",
        options: ["preview", "json"],
      }),
      command("deploy:logs", "Print the deployment's logs", {
        path: ["deploy", "logs"],
        usage: "sixb deploy logs [service] [--preview <branch>] [--follow] [--tail <lines>]",
        options: ["preview", "follow", "tail"],
        maximumPositionals: 1,
      }),
      ...(["restart", "start", "stop"] as const).map((action) =>
        command(`deploy:${action}`, `${capitalize(action)} one service, or every service`, {
          path: ["deploy", action],
          usage: `sixb deploy ${action} [service] [--preview <branch>]`,
          options: ["preview"],
          maximumPositionals: 1,
        })
      ),
    ],
  },
  {
    name: "env",
    summary: "Keep the project's environment variables in one place",
    usage: "sixb env <init|pull|set|status>",
    children: [
      command("env:init", "Move a project's values to its source and write sixb.env.ts", {
        path: ["env", "init"],
        usage: "sixb env init [doppler-project] [--dev <file>] [--prod <file>]",
        options: ["dev", "prod"],
        maximumPositionals: 1,
      }),
      command("env:pull", "Write .env from the project's source", {
        path: ["env", "pull"],
        options: ["env", "token-file", "force"],
      }),
      command("env:set", "Set one value in the project's source", {
        path: ["env", "set"],
        usage: "sixb env set <name> --env <dev|prod>",
        options: ["env"],
        minimumPositionals: 1,
        maximumPositionals: 1,
      }),
      command("env:status", "Show which variables have values, without showing them", {
        path: ["env", "status"],
      }),
    ],
  },
]

export interface CliHelpItem {
  readonly label: string
  readonly value: string
}

export interface CliHelp {
  readonly path: readonly string[]
  readonly usage: string
  readonly summary: string
  readonly commands: readonly CliHelpItem[]
  readonly options: readonly CliHelpItem[]
}

export interface ParsedCliOptions {
  readonly [name: string]: string | boolean | readonly string[] | undefined
}

export type ParsedCli =
  | { readonly kind: "help"; readonly help: CliHelp }
  | { readonly kind: "version" }
  | {
      readonly kind: "command"
      readonly id: LocalCommandId
      readonly path: readonly string[]
      readonly positionals: readonly string[]
      readonly options: ParsedCliOptions
    }

export class CliUsageError extends Error {
  /** The command's help; null when no command was recognized. */
  readonly help: CliHelp | null
  readonly exitCode = 2

  constructor(message: string, help: CliHelp | null) {
    super(message)
    this.name = "CliUsageError"
    this.help = help
  }
}

/** This package's own commands, as `@sixb/cli`'s help lists them. */
export const PROJECT_COMMANDS: readonly string[] = commandTree.map((node) => node.name)

/** Whether `name` is one of this package's own commands, rather than one `@sixb/cli` runs. */
export function isProjectCommand(name: string): boolean {
  return PROJECT_COMMANDS.includes(name)
}

export function parseCliArgs(args: readonly string[]): ParsedCli {
  const [first, ...rest] = args
  if (first === "--version" || first === "-v" || first === "version") {
    if (rest.length > 0) throw new CliUsageError(`${first} accepts no arguments.`, null)
    return { kind: "version" }
  }
  // `sixb --help dev` reads as `sixb help dev`.
  if (first === "help" || first === "--help" || first === "-h") return parseHelpArgs(rest)

  const root = commandTree.find((node) => node.name === first)
  if (!root) throw unknownCommand(first)
  refuseSeparateWorkers(args)
  return parseLocalCommand(root, args)
}

export function stringOption(options: ParsedCliOptions, name: CliOptionName): string | undefined {
  const value = options[name]
  return typeof value === "string" ? value : undefined
}

export function booleanOption(options: ParsedCliOptions, name: CliOptionName): boolean {
  return options[name] === true
}

export function repeatedOption(options: ParsedCliOptions, name: CliOptionName): readonly string[] {
  const value = options[name]
  return Array.isArray(value) ? value : typeof value === "string" ? [value] : []
}

/**
 * Whether wrong input goes to a person at a terminal, as the command's help. Anywhere else it is
 * JSON on stderr, as `@sixb/cli` writes it, where a program reads it.
 */
export function showsUsageHelp(
  error: CliUsageError,
  args: readonly string[],
  output: { readonly isTTY: boolean; readonly env: Readonly<Record<string, string | undefined>> }
): boolean {
  return (
    error.help !== null &&
    output.isTTY &&
    output.env.SIXB_OUTPUT !== "json" &&
    !wantsManagementJson(args) &&
    !args.includes("--json")
  )
}

export function wantsManagementJson(args: readonly string[]): boolean {
  return (
    ["deploy", "connect"].includes(args[0] ?? "") &&
    args.some((argument) => argument === "--json" || argument.startsWith("--json="))
  )
}

function command(
  id: LocalCommandId,
  summary: string,
  input: {
    readonly path?: readonly string[]
    readonly usage?: string
    readonly options?: readonly CliOptionName[]
    readonly optionHelp?: CommandNode["optionHelp"]
    readonly repeatable?: readonly CliOptionName[]
    readonly minimumPositionals?: number
    readonly maximumPositionals?: number
    readonly passthrough?: boolean
  } = {}
): CommandNode {
  const path = input.path ?? [id]
  return {
    name: path.at(-1) ?? id,
    id,
    summary,
    usage: input.usage ?? `sixb ${path.join(" ")}`,
    options: input.options,
    ...(input.optionHelp ? { optionHelp: input.optionHelp } : {}),
    repeatable: input.repeatable,
    minimumPositionals: input.minimumPositionals,
    maximumPositionals: input.maximumPositionals ?? 0,
    ...(input.passthrough ? { passthrough: true } : {}),
  }
}

/** The root help and every API command are `@sixb/cli`'s, so what reaches here is neither. */
function unknownCommand(name = ""): CliUsageError {
  const kind = name.startsWith("-") ? "option" : "command"
  return new CliUsageError(`Unknown ${kind} '${name}'. Run 'sixb --help'.`, null)
}

/** Each worker type could run in a process of its own, and `worker-group` ran several. */
function refuseSeparateWorkers([serve, role, type]: readonly string[]): void {
  if (serve !== "serve") return
  const named = role === "worker" && type !== undefined && !type.startsWith("-")
  if (role !== "worker-group" && !named) return

  const removed = named ? `serve worker ${type}` : "serve worker-group"
  throw new CliUsageError(
    `'sixb ${removed}' was removed. Run 'sixb serve worker' for all background work, and ` +
      "'sixb serve agents' for agents.",
    null
  )
}

function parseHelpArgs(path: readonly string[]): ParsedCli {
  const root = commandTree.find((node) => node.name === path[0])
  if (!root) throw unknownCommand(path[0])

  let node = root
  for (const name of path.slice(1)) {
    const child = node.children?.find((candidate) => candidate.name === name)
    if (!child) throw new CliUsageError(`Unknown command '${path.join(" ")}'.`, helpFor(node, path))
    node = child
  }
  return { kind: "help", help: helpFor(node, path) }
}

function parseLocalCommand(root: CommandNode, args: readonly string[]): ParsedCli {
  let node = root
  let index = 1
  const path = [root.name]

  while (node.children) {
    const next = args[index]
    const child = node.children.find((candidate) => candidate.name === next)
    // A command that also has subcommands runs itself when no subcommand follows.
    if (!child && node.id && (next === undefined || next.startsWith("-"))) break
    if (!next || next === "--help" || next === "-h") {
      return { kind: "help", help: helpFor(node, path) }
    }
    if (next.startsWith("-")) {
      throw new CliUsageError(`'${path.join(" ")}' requires a subcommand.`, helpFor(node, path))
    }
    if (!child) {
      throw new CliUsageError(`Unknown ${path.join(" ")} command '${next}'.`, helpFor(node, path))
    }
    node = child
    path.push(next)
    index++
  }

  if (!node.id) throw new Error(`[SixbCLI] Command '${path.join(" ")}' has no handler.`)
  const remaining = args.slice(index)
  if (requestsHelp(node.passthrough ? remaining.slice(0, firstPositional(remaining)) : remaining)) {
    return { kind: "help", help: helpFor(node, path) }
  }
  const { options, positionals } = parseOptions(node, path, remaining)
  return { kind: "command", id: node.id, path, positionals, options }
}

/** Where the first positional is, past options and the values they take. */
function firstPositional(args: readonly string[]): number {
  for (let index = 0; index < args.length; index++) {
    const argument = args[index] ?? ""
    if (argument === "--" || !argument.startsWith("-")) return index
    const definition = CLI_OPTION_DEFINITIONS[argument.slice(2) as CliOptionName]
    if (definition?.kind === "string") index++
  }
  return args.length
}

function requestsHelp(args: readonly string[]): boolean {
  const separator = args.indexOf("--")
  const options = separator < 0 ? args : args.slice(0, separator)
  return options.includes("--help") || options.includes("-h")
}

function parseOptions(
  node: CommandNode,
  path: readonly string[],
  args: readonly string[]
): { readonly options: ParsedCliOptions; readonly positionals: readonly string[] } {
  const options: Record<string, string | boolean | string[]> = {}
  const positionals: string[] = []
  const allowed = new Set(node.options ?? [])
  const repeatable = new Set(node.repeatable ?? [])
  let positionalOnly = false

  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === undefined) continue
    // A script's own `--` is one of its arguments.
    if (argument === "--" && !(node.passthrough && positionalOnly)) {
      positionalOnly = true
      continue
    }
    if (positionalOnly || !argument.startsWith("-")) {
      positionals.push(argument)
      if (node.passthrough) positionalOnly = true
      continue
    }
    if (!argument.startsWith("--")) {
      throw new CliUsageError(`Unknown option '${argument}'.`, helpFor(node, path))
    }

    const equalsIndex = argument.indexOf("=")
    const name = argument.slice(2, equalsIndex < 0 ? undefined : equalsIndex) as CliOptionName
    const definition = CLI_OPTION_DEFINITIONS[name]
    if (!definition || !allowed.has(name)) {
      throw new CliUsageError(
        `Unknown option '--${name}' for '${path.join(" ")}'.`,
        helpFor(node, path)
      )
    }
    if (options[name] !== undefined && !repeatable.has(name)) {
      throw new CliUsageError(`--${name} may only be provided once.`, helpFor(node, path))
    }

    if (definition.kind === "optional") {
      // Its value is the next argument unless that is another option: `--branch` alone, or
      // `--branch main`.
      const next = args[index + 1]
      const value =
        equalsIndex >= 0
          ? argument.slice(equalsIndex + 1)
          : next !== undefined && !next.startsWith("-")
            ? args[++index]
            : true
      if (value === "") {
        throw new CliUsageError(`--${name}= requires a value.`, helpFor(node, path))
      }
      options[name] = value ?? true
      continue
    }

    if (definition.kind === "boolean") {
      if (equalsIndex >= 0) {
        throw new CliUsageError(`--${name} does not accept a value.`, helpFor(node, path))
      }
      options[name] = true
      continue
    }

    const value = equalsIndex < 0 ? args[++index] : argument.slice(equalsIndex + 1)
    if (!value || value.startsWith("--")) {
      throw new CliUsageError(`--${name} requires a value.`, helpFor(node, path))
    }
    if (repeatable.has(name)) {
      const values = options[name]
      options[name] = Array.isArray(values) ? [...values, value] : [value]
    } else {
      options[name] = value
    }
  }

  const minimum = node.minimumPositionals ?? 0
  const maximum = node.maximumPositionals ?? 0
  if (positionals.length < minimum || positionals.length > maximum) {
    throw new CliUsageError(`Invalid arguments for '${path.join(" ")}'.`, helpFor(node, path))
  }
  if (typeof options["api-url"] === "string" && typeof options.profile === "string") {
    throw new CliUsageError("--api-url and --profile cannot be used together.", helpFor(node, path))
  }
  const misused = node.id === "deploy" ? misusedDeployOption(options) : null
  if (misused) throw new CliUsageError(misused, helpFor(node, path))
  return { options, positionals }
}

/** Each would otherwise be ignored, and `--refresh` alone would deploy production. */
function misusedDeployOption(options: ParsedCliOptions): string | null {
  if (options.refresh && options.preview === undefined) return "--refresh requires --preview."
  if (options["destroy-preview"] === undefined) return null

  const other = ["preview", "ref", "dry-run"].find((name) => options[name] !== undefined)
  return other ? `--destroy-preview and --${other} cannot be used together.` : null
}

function capitalize(value: string): string {
  return `${value.charAt(0).toUpperCase()}${value.slice(1)}`
}

function helpFor(node: CommandNode, path: readonly string[]): CliHelp {
  const prefix = `sixb ${path.join(" ")}`
  return {
    path: [...path],
    usage: node.usage,
    summary: node.summary,
    commands: (node.children ?? []).map((child) => ({
      label: child.usage.startsWith(`${prefix} `)
        ? child.usage.slice(prefix.length + 1)
        : child.name,
      value: child.summary,
    })),
    options: [
      ...(node.options ?? []).map((name) => {
        const { syntax, summary } = node.optionHelp?.[name] ?? CLI_OPTION_DEFINITIONS[name]
        return { label: syntax, value: summary }
      }),
      { label: "--help", value: "Show this help" },
    ],
  }
}
