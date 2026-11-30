import { isHelp, requestsHelp } from "./arguments"
import { isInstanceCommand } from "./commands"
import { login, logout, profile } from "./commands/auth"
import { renderHelp } from "./commands/metadata"
import { status } from "./commands/status"
import { fail, writeText } from "./output"
import { resolveProfile } from "./profiles"
import { createInstanceApiClient, runInstanceCli } from "./run"

const CONNECTION_FLAGS = new Set(["api-url", "profile", "token"])

/**
 * Runs `args` when they name an API, account or help command, as `@sixb/cli` and a project's own
 * `sixb` both do. Resolves false for anything else, such as a project command, which the caller
 * runs or refuses.
 */
export async function runApiCommand(args: readonly string[]): Promise<boolean> {
  const [command, ...rest] = args

  // `sixb --profile prod objects list`: the connection, then the command.
  if (command && CONNECTION_FLAGS.has(command.slice(2).split("=")[0] ?? "")) {
    if (!isInstanceCommand(extractConnectionOptions(args).commandArgs[0] ?? "")) return false
    await runInstanceCommand(args)
    return true
  }

  if (!command) {
    writeText(renderHelp())
    return true
  }

  if (isHelp(command)) {
    if (rest.length === 0) {
      writeText(renderHelp())
      return true
    }
    const [subject = ""] = rest
    if (subject === "login") await login(["--help"])
    else if (subject === "logout") await logout(["--help"])
    else if (subject === "profile") await profile(["--help"])
    else if (isInstanceCommand(subject)) {
      await runInstanceCli({ args: [...rest, "--help"], connection: { baseUrl: "" } })
    } else return false
    return true
  }

  if (command === "login") await login(rest)
  else if (command === "logout") await logout(rest)
  else if (command === "profile") await profile(rest)
  else if (isInstanceCommand(command)) await runInstanceCommand(args)
  else return false
  return true
}

async function runInstanceCommand(args: readonly string[]): Promise<void> {
  const { commandArgs, apiUrl, profile: profileName, token } = extractConnectionOptions(args)
  if (requestsHelp(commandArgs)) {
    await runInstanceCli({ args: commandArgs, connection: { baseUrl: "" } })
    return
  }
  const resolved = await resolveProfile({
    ...(apiUrl ? { apiUrl } : {}),
    ...(profileName ? { profile: profileName } : {}),
    ...(token ? { token } : {}),
    defaultApiUrl: "",
  })
  const connection = {
    baseUrl: resolved.apiUrl,
    ...(resolved.token ? { token: resolved.token } : {}),
    ...(resolved.runId ? { runId: resolved.runId } : {}),
  }
  if (commandArgs[0] === "status") {
    return status(createInstanceApiClient(connection), commandArgs.slice(1), {
      ...(resolved.token ? { authenticated: true } : {}),
      ...(resolved.profile ? { profile: resolved.profile } : {}),
      ...(resolved.source === "default" ? {} : { source: resolved.source }),
    })
  }
  await runInstanceCli({ args: commandArgs, connection })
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
