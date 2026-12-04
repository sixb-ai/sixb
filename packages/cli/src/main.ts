#!/usr/bin/env node

// `@sixb/cli`'s `sixb`: it runs API, account and help commands itself, wherever it is. Anything else
// is a project command, which the project's own `sixb` runs, at the version the project pins.
import { readFile } from "node:fs/promises"
import { isHelp } from "./arguments"
import { runApiCommand } from "./cli"
import { renderHelp } from "./commands/metadata"
import { fail, INSTANCE_CLI_VERSION, reportError, writeText } from "./output"
import { findProjectRoot, findProjectSixb, PROJECT_COMMANDS, runProjectSixb } from "./project"

async function main(args: readonly string[]): Promise<void> {
  const [command] = args

  if (command === "--version" || command === "-v" || command === "version") {
    return writeText(await versionLine())
  }
  if (await runApiCommand(args)) return

  const project = findProjectSixb()
  if (project) return runProjectSixb(project)

  // `sixb help dev` outside a project: there is no help to hand it to.
  if (command && isHelp(command)) return writeText(renderHelp())

  if (command && PROJECT_COMMANDS.has(command)) {
    if (!process.versions.bun) {
      fail(
        `'sixb ${command}' runs on Bun, and this sixb runs on Node.`,
        "runtime_unavailable",
        "Install Bun from https://bun.sh, then run the command again."
      )
    }
    const root = findProjectRoot()
    if (root) {
      fail(
        `This project has no sixb installed, which runs 'sixb ${command}'.`,
        "runtime_unavailable",
        `Run 'bun install' in ${root}, or 'bun add @sixb/sixb' if the project doesn't list it.`
      )
    }
    fail(
      `'sixb ${command}' runs in a Sixb project, and there is none here.`,
      "runtime_unavailable",
      command === "connect"
        ? "Run it with 'bunx @sixb/sixb@latest connect', which needs no project."
        : "Run it in a project folder, or create one: bun create sixb <dir>."
    )
  }

  fail(
    `Unknown ${command?.startsWith("-") ? "option" : "command"} '${command}'. Run 'sixb --help'.`
  )
}

/**
 * The installed package's version. An agent's sandbox holds the bundle alone, and its preflight
 * reads the version of the contract instead.
 */
async function versionLine(): Promise<string> {
  const manifest = await readFile(new URL("../../package.json", import.meta.url), "utf8")
    .then((text) => JSON.parse(text) as { readonly name?: unknown; readonly version?: unknown })
    .catch(() => null)
  return manifest?.name === "@sixb/cli"
    ? `sixb v${manifest.version}`
    : `sixb CLI ${INSTANCE_CLI_VERSION}`
}

const args = process.argv.slice(2)
try {
  await main(args)
} catch (error) {
  process.exitCode = reportError(error, { json: args.includes("--json") })
}
