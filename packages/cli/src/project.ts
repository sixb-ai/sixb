import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"

/**
 * What a project's `sixb` adds to these commands. `@sixb/cli` does not route by it: whatever it does
 * not run itself goes to the project's `sixb`. It only lets one run outside a project say where it
 * runs.
 */
export const PROJECT_COMMANDS: ReadonlySet<string> = new Set([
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
  "connect",
])

/**
 * The entry of the `sixb` package the project in `cwd` installed, at the version it pins: its
 * `sixb/command` export, under the `bun` condition alone. Null outside such a project, and on Node,
 * where the entry cannot run.
 */
export function findProjectSixb(cwd: string = process.cwd()): string | null {
  if (!process.versions.bun) return null

  // `createRequire` resolves as a module beside the file it is given, which need not exist.
  try {
    return createRequire(join(resolve(cwd), "package.json")).resolve("sixb/command")
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

/** Runs a command on the project's `sixb`, on this Bun, with inherited stdio; resolves its exit code. */
export async function runProjectSixb(entry: string, args: readonly string[]): Promise<number> {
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

/** The nearest folder from `cwd` up that holds a `sixb.config.ts`. */
export function findProjectRoot(cwd: string = process.cwd()): string | null {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "sixb.config.ts"))) return dir
    if (dirname(dir) === dir) return null
  }
}

function isNotFound(error: unknown): boolean {
  const code = (error as { readonly code?: unknown } | null)?.code
  return code === "MODULE_NOT_FOUND" || code === "ERR_PACKAGE_PATH_NOT_EXPORTED"
}
