#!/usr/bin/env node

// `sixb` outside a project: API, account and help commands. Project commands (`dev`, `serve`,
// `build`, `deploy`, ...) run on the project's own `sixb` package.
import { isHelp } from "./arguments"
import { runApiCommand } from "./cli"
import { renderHelp } from "./commands/metadata"
import { findProjectCli, PROJECT_COMMANDS, projectCliUnavailable, runProjectCli } from "./delegate"
import { fail, INSTANCE_CLI_VERSION, reportError, writeText } from "./output"

async function main(args: readonly string[]): Promise<void> {
  const [command, ...rest] = args

  if (command === "--version" || command === "-v" || command === "version") {
    return writeText(`sixb CLI ${INSTANCE_CLI_VERSION}`)
  }

  if (command && isHelp(command) && PROJECT_COMMANDS.has(rest[0] ?? "")) {
    const projectCli = findProjectCli()
    if (projectCli) {
      process.exitCode = await runProjectCli(projectCli, ["help", ...rest])
      return
    }
  }

  if (await runApiCommand(args)) return
  if (command && isHelp(command)) return writeText(renderHelp())

  const projectCli = findProjectCli()
  if (command && projectCli && PROJECT_COMMANDS.has(command)) {
    process.exitCode = await runProjectCli(projectCli, args)
    return
  }

  if (command && PROJECT_COMMANDS.has(command)) {
    const { message, hint } = projectCliUnavailable(command)
    fail(message, "runtime_unavailable", hint)
  }

  fail(`Unknown command '${command}'. Run 'sixb --help'.`)
}

try {
  await main(process.argv.slice(2))
} catch (error) {
  process.exitCode = reportError(error)
}
