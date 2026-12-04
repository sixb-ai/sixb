import { createRequire } from "node:module"
import { join } from "node:path"

/**
 * The entry of the project's own `@sixb/sixb` package, which runs its services, release steps and
 * scripts: the file its `@sixb/sixb/command` export names, as Bun resolves it. A bin link in
 * `node_modules/.bin` is whichever package installed it last.
 */
export function resolveProjectSixb(project: string): string {
  try {
    return createRequire(join(project, "package.json")).resolve("@sixb/sixb/command")
  } catch (error) {
    throw new Error(
      `[SshTarget] ${project} has no @sixb/sixb installed, which runs its services. ` +
        "Add `@sixb/sixb` to the project's dependencies.",
      { cause: error }
    )
  }
}
