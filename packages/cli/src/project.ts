import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

/**
 * The project commands, so one run outside a project can say where it runs. Routing does not read
 * this: whatever `@sixb/cli` does not run itself goes to the project's `sixb`.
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
  "worker",
])

/**
 * The entry of the `@sixb/sixb` package the project in `cwd` installed, at the version it pins:
 * its `@sixb/sixb/command` export, under the `bun` condition alone. Null outside such a project, and
 * on Node, where the entry cannot run.
 */
export function findProjectSixb(cwd: string = process.cwd()): string | null {
  if (!process.versions.bun) return null

  // Resolved only from a folder that installed it: with no `node_modules` above, Bun would fetch
  // `@sixb/sixb@latest` from the registry to answer, and run it.
  const installedIn = findInstalledSixb(cwd)
  if (!installedIn) return null

  // `createRequire` resolves as a module beside the file it is given, which need not exist.
  try {
    return createRequire(join(installedIn, "package.json")).resolve("@sixb/sixb/command")
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

/** The nearest folder from `cwd` up whose `node_modules` holds the `@sixb/sixb` package. */
function findInstalledSixb(cwd: string): string | null {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules", "@sixb", "sixb", "package.json"))) return dir
    if (dirname(dir) === dir) return null
  }
}

/**
 * Runs this command line on the project's `sixb`, in this process, which its entry runs on import.
 * A child process would need each signal passed on exactly once, and a signal reaches either this
 * process alone (`kill`, `docker stop`) or the child too (a terminal's ctrl+c, a service manager
 * stopping the group), which nothing here can tell apart.
 */
export async function runProjectSixb(entry: string): Promise<void> {
  // What the entry restarts itself by, as `dev` does, and where it reads its arguments after.
  process.argv[1] = entry
  await import(pathToFileURL(entry).href)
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
