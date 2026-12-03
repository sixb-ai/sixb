import { join } from "node:path"
import { loadEnvConfig } from "./env-config"
import { readEnvFile } from "./env-file"
import { SixbCliError } from "./errors"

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
