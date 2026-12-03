import { join } from "node:path"
import { type BranchEndpoint, parseBranchEndpoint } from "@sixb/core/internal/branches"
import { loadEnvConfig } from "./env-config"
import { readEnvFile } from "./env-file"
import { SixbCliError } from "./errors"

/**
 * The deployment's setting for what else a branch's sandbox may reach, beyond production's
 * storage, lake, files, broker and queues, the git host, the package registries and the models'
 * providers: comma-separated `https://` origins and `host:port` TCP services, such as a service
 * production's values point at. A branch holds production's keys: what is not listed stays out of
 * its reach, so it makes no live side effect outside the project's own services.
 */
export const BRANCH_ALLOW_ENV = "SIXB_BRANCH_ALLOW"

/**
 * What `SIXB_BRANCH_ALLOW` names. A URL of another scheme, such as `redis://` or `http://`, is
 * refused rather than allowed as nothing: its service is reached over TCP, named `host:port`.
 */
export function branchAllowedTargets(
  value: string | undefined = process.env[BRANCH_ALLOW_ENV]
): BranchEndpoint[] {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const address = parseBranchEndpoint(entry)
      if (!address) {
        throw new SixbCliError(
          `[SixbWorker] ${BRANCH_ALLOW_ENV} holds '${entry}', which is neither an https:// origin nor a TCP service as host:port. Name a Redis at redis://redis.shop.example:6379 as redis.shop.example:6379.`
        )
      }

      return { name: address.url.replace(/^https:\/\//, ""), url: address.url }
    })
}

/**
 * The values production started with, for each branch the worker starts: the project's `.env`,
 * which Bun loaded into production as it started, and every variable `sixb.env.ts` declares that
 * production holds otherwise (a deployment may set them in the environment instead). What
 * production holds wins, as it did over the file when production started. Read again for each
 * start, so a branch follows production's last deploy.
 */
export function branchProductionEnv(
  projectRoot: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): () => Promise<Readonly<Record<string, string>>> {
  return async () => {
    const path = join(projectRoot, ".env")
    const file = (await Bun.file(path).exists()) ? await readEnvFile(path) : {}

    const declared = Object.keys((await loadEnvConfig(projectRoot))?.vars ?? {})
    const held = Object.fromEntries(
      declared.flatMap((name) => {
        const value = env[name]
        return value === undefined ? [] : [[name, value]]
      })
    )

    const values = { ...file, ...held }
    if (Object.keys(values).length === 0) {
      throw new SixbCliError(
        `[SixbWorker] A branch runs with production's values, and production has none to give it: no ${path}, and no variable sixb.env.ts declares is set.`,
        {
          remediation:
            "Start production from a project with a .env (`sixb env pull --env prod` writes one), or declare its variables in sixb.env.ts.",
        }
      )
    }
    return values
  }
}
