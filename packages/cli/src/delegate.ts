import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"

/**
 * Commands owned by `@sixb/project-cli`: they run a Sixb project on the framework it installed,
 * so they run the project's own copy, at the version it pins.
 */
export const PROJECT_COMMANDS = new Set([
  "dev",
  "serve",
  "check",
  "typegen",
  "build",
  "run",
  "env",
  "deploy",
  "desktop",
  "db",
  "lake",
  "init",
  "agent",
  "connect",
])

/**
 * What `@sixb/project-cli` exports for `sixb` to run. It has no command of its own, and exports it
 * under the `bun` condition alone: it runs from source, on Bun.
 */
const PROJECT_CLI_ENTRY = "@sixb/project-cli/command"

/**
 * The entry point of the `@sixb/project-cli` to run: the one the project in `cwd` installed, else
 * one installed beside this CLI, as a global install of both puts it. Null when there is neither.
 * Resolves on Bun only, which is where the entry runs.
 */
export function findProjectCli(
  cwd: string = process.cwd(),
  cliLocation: string = import.meta.url
): string | null {
  if (!process.versions.bun) return null

  // `createRequire` resolves as a module beside the file it is given, which need not exist.
  for (const from of [join(resolve(cwd), "package.json"), cliLocation]) {
    try {
      return createRequire(from).resolve(PROJECT_CLI_ENTRY)
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
  }
  return null
}

/** Run `@sixb/project-cli` on this Bun with inherited stdio and return its exit code. */
export async function runProjectCli(entry: string, args: readonly string[]): Promise<number> {
  return new Promise((resolveExit, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { stdio: "inherit" })
    const onSigint = () => child.kill("SIGINT")
    const onSigterm = () => child.kill("SIGTERM")
    process.on("SIGINT", onSigint)
    process.on("SIGTERM", onSigterm)
    child.on("error", (error) => {
      process.off("SIGINT", onSigint)
      process.off("SIGTERM", onSigterm)
      reject(error)
    })
    child.on("close", (code, signal) => {
      process.off("SIGINT", onSigint)
      process.off("SIGTERM", onSigterm)
      if (signal) resolveExit(128)
      else resolveExit(code ?? 1)
    })
  })
}

/** Project commands that need no project: a global install of `@sixb/project-cli` runs them. */
const COMMANDS_OUTSIDE_A_PROJECT = new Set(["agent", "connect"])

/** Why a project command has no `@sixb/project-cli` to run on, and what to do about it. */
export function projectCliUnavailable(
  command: string,
  cwd: string = process.cwd()
): { readonly message: string; readonly hint: string } {
  if (!process.versions.bun) {
    return {
      message: `'sixb ${command}' runs on Bun, and this sixb runs on Node.`,
      hint: "Install Bun from https://bun.sh, then run the command again.",
    }
  }

  const project = findProjectRoot(cwd)
  if (project) {
    return {
      message: `This project has no @sixb/project-cli installed, which runs 'sixb ${command}'.`,
      hint: dependsOnProjectCli(project)
        ? `Run 'bun install' in ${project}.`
        : `Run 'bun add @sixb/project-cli' in ${project}.`,
    }
  }

  if (command === "init") {
    return {
      message: "'sixb init' runs on @sixb/project-cli, which is not installed here.",
      hint: "Run 'bun create sixb <dir>' to create a project.",
    }
  }

  if (COMMANDS_OUTSIDE_A_PROJECT.has(command)) {
    return {
      message: `'sixb ${command}' runs on @sixb/project-cli, which is not installed beside sixb.`,
      hint: "Run 'bun add --global @sixb/project-cli'.",
    }
  }

  return {
    message: `'sixb ${command}' runs a Sixb project, and there is none here.`,
    hint: "Run it in a project folder: one with a sixb.config.ts.",
  }
}

/** The nearest folder from `cwd` up that holds a `sixb.config.ts`. */
function findProjectRoot(cwd: string): string | null {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "sixb.config.ts"))) return dir
    if (dirname(dir) === dir) return null
  }
}

/** Whether the project lists `@sixb/project-cli`, so that installing its dependencies adds it. */
function dependsOnProjectCli(project: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(project, "package.json"), "utf8")) as Record<
      string,
      Record<string, unknown> | undefined
    >
    return ["dependencies", "devDependencies"].some(
      (field) => manifest[field]?.["@sixb/project-cli"] !== undefined
    )
  } catch {
    return false
  }
}

function isNotFound(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code
  return code === "MODULE_NOT_FOUND" || code === "ERR_PACKAGE_PATH_NOT_EXPORTED"
}
