import { mkdir, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { LoadedSixbHost } from "./loadSixb"
import { agentsNeeded } from "./worker-registry"

/**
 * Set by a deploy target to a file path: `sixb check --migrate`, the one command of a deploy that
 * loads the project next to its database, writes there which services the project has work for. The
 * target then starts no process for the rest.
 */
export const NEEDED_SERVICES_ENV_VAR = "SIXB_NEEDED_SERVICES"

/** Writes `{ "agents": false }` for a project without agents, when a deploy asks. */
export async function writeNeededServices(
  sixb: LoadedSixbHost,
  env: Record<string, string | undefined> = process.env
): Promise<void> {
  const path = env[NEEDED_SERVICES_ENV_VAR]
  if (!path) return

  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify({ agents: agentsNeeded(sixb) })}\n`)
}
