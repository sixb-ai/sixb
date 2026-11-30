import { createRequire } from "node:module"
import { join } from "node:path"

/**
 * The entry of the project's own `@sixb/project-cli`, which runs its services, release steps and
 * scripts. Resolved as Bun resolves it, from source. The server runs it directly rather than
 * through `sixb`, whose launcher is a shell script and which would stand between the supervisor
 * and the role it supervises.
 */
export function resolveProjectCli(project: string): string {
  try {
    return createRequire(join(project, "package.json")).resolve("@sixb/project-cli/command")
  } catch (error) {
    throw new Error(
      `[SshTarget] ${project} has no @sixb/project-cli installed, which runs its services. ` +
        "Add it to the project's dependencies.",
      { cause: error }
    )
  }
}
