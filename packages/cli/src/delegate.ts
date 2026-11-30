import { spawn } from "node:child_process"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"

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

function isNotFound(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code
  return code === "MODULE_NOT_FOUND" || code === "ERR_PACKAGE_PATH_NOT_EXPORTED"
}
