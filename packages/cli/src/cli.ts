import { isHelp, requestsHelp } from "./arguments"
import { branchFailure, type CommandConnection, instanceTarget } from "./branch-use"
import { dispatch, isInstanceCommand } from "./commands"
import { login, logout, profile } from "./commands/auth"
import { renderHelp } from "./commands/metadata"
import { use } from "./commands/use"
import { CliError, fail, writeText } from "./output"
import { type ResolvedProfile, resolveProfile, selectInstance, signedOutOf } from "./profiles"
import { createInstanceApiClient } from "./run"

const CONNECTION_FLAGS = new Set(["api-url", "profile", "token"])

/** The branches are production's to manage: these commands never go to one `sixb use` chose. */
const PRODUCTION_COMMANDS = new Set(["branches", "preview"])

/**
 * Runs `args` when they name an API, account or help command, as `@sixb/cli` and a project's own
 * `sixb` both do. Resolves false for anything else, such as a project command, which the caller
 * runs or refuses.
 */
export async function runApiCommand(args: readonly string[]): Promise<boolean> {
  const [command, ...rest] = args

  // `sixb --profile prod objects list` is `sixb objects --profile prod list`.
  const flags = leadingConnectionFlags(args)
  if (flags.length > 0) {
    const [named, ...following] = args.slice(flags.length)
    if (!named) fail("Connection flags go with a command: sixb status --profile <name>.")
    return runApiCommand(isHelp(named) ? [named, ...following] : [named, ...flags, ...following])
  }

  if (!command || (isHelp(command) && (rest.length === 0 || isHelp(rest[0])))) {
    writeText(renderHelp())
    return true
  }

  // `sixb help objects` is `sixb objects --help`.
  if (isHelp(command)) return runApiCommand([...rest, "--help"])

  if (command === "login") await login(rest)
  else if (command === "logout") await logout(rest)
  else if (command === "profile") await profile(rest)
  else if (command === "use") await use(rest)
  else if (isInstanceCommand(command)) await runInstanceCommand(args)
  else return false
  return true
}

async function runInstanceCommand(args: readonly string[]): Promise<void> {
  const { commandArgs, ...flags } = extractConnectionOptions(args)
  const [command = "", ...rest] = commandArgs
  // Help needs no connection.
  if (requestsHelp(rest)) return dispatch(createInstanceApiClient({ baseUrl: "" }), command, rest)

  // A branch in use needs nothing of production's sign-in until its token is due. `--token`, a
  // production credential, sends the command to production, as the branches' own commands go.
  const selected = await selectInstance(flags)
  const used = selected?.profile
  const branch =
    flags.token === undefined && !PRODUCTION_COMMANDS.has(command) ? used?.stored.branch : undefined
  const resolved: ResolvedProfile & CommandConnection =
    branch && used
      ? { apiUrl: used.stored.apiUrl, profile: used.name, branch, source: selected.source }
      : await resolveProfile(flags)
  // Branches live next to production: never in the project's own `sixb dev`, whose answers would
  // be about this computer's local data.
  if (PRODUCTION_COMMANDS.has(command) && resolved.source === "default") {
    fail(
      "Branches run next to production, as you: no profile is signed in to it.",
      "profile_required",
      "Run 'sixb login <production api url>' first."
    )
  }
  const target = await instanceTarget(resolved)

  // Where it goes, when it isn't production: on stderr, so `--json` output stays as it is.
  if (target.kind !== "production") {
    process.stderr.write(`→ ${target.branch}${target.kind === "here" ? " · this computer" : ""}\n`)
  }

  const api = createInstanceApiClient({
    baseUrl: target.baseUrl,
    ...(target.token ? { token: target.token } : {}),
    ...(target.kind !== "here" && target.renewToken ? { renewToken: target.renewToken } : {}),
    ...(resolved.runId ? { runId: resolved.runId } : {}),
  })
  await dispatch(api, command, rest, {
    ...(target.kind !== "production" || target.token ? { authenticated: true } : {}),
    ...(resolved.profile ? { profile: resolved.profile } : {}),
    ...(resolved.source === "default" ? {} : { source: resolved.source }),
  }).catch((error: unknown) => {
    // A command before this one found the sign-in ended, and forgot it: the profile holds none.
    const refused = error instanceof CliError && error.body.status === 401
    if (refused && resolved.profile && target.kind === "production" && !target.token) {
      throw signedOutOf(resolved.profile, resolved.apiUrl)
    }
    throw branchFailure(error, target)
  })
}

/** The connection flags before the command, with their values. */
function leadingConnectionFlags(args: readonly string[]): readonly string[] {
  let end = 0
  while (isConnectionFlag(args[end])) {
    const separate = !args[end]?.includes("=") && !args[end + 1]?.startsWith("--")
    end += separate ? 2 : 1
  }
  return args.slice(0, end)
}

function isConnectionFlag(argument: string | undefined): boolean {
  if (!argument?.startsWith("--")) return false
  return CONNECTION_FLAGS.has(argument.slice(2).split("=")[0] ?? "")
}

function extractConnectionOptions(args: readonly string[]): {
  readonly commandArgs: readonly string[]
  readonly apiUrl?: string
  readonly profile?: string
  readonly token?: string
} {
  const commandArgs: string[] = []
  const values: Record<string, string | undefined> = {}

  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === "--") {
      commandArgs.push(...args.slice(index))
      break
    }
    if (!argument?.startsWith("--")) {
      if (argument !== undefined) commandArgs.push(argument)
      continue
    }

    const equalsIndex = argument.indexOf("=")
    const name = argument.slice(2, equalsIndex < 0 ? undefined : equalsIndex)
    if (!CONNECTION_FLAGS.has(name)) {
      commandArgs.push(argument)
      continue
    }

    if (values[name] !== undefined) {
      fail(`--${name} may only be provided once.`)
    }

    const value = equalsIndex < 0 ? args[++index] : argument.slice(equalsIndex + 1)
    if (!value || value.startsWith("--")) {
      fail(`--${name} requires a value.`)
    }
    values[name] = value
  }

  if (values["api-url"] && values.profile) {
    fail("--api-url and --profile cannot be used together.")
  }

  return {
    commandArgs,
    ...(values["api-url"] ? { apiUrl: values["api-url"] } : {}),
    ...(values.profile ? { profile: values.profile } : {}),
    ...(values.token ? { token: values.token } : {}),
  }
}
