import { join } from "node:path"
import { ENV_CONFIG_FILE, loadEnvConfig, missingEnvVars } from "./env-config"
import { readEnvFile } from "./env-file"
import { errorMessage, SixbCliError } from "./errors"

/** The files Bun filled this process's environment from. */
const LOCAL_ENV_FILES = ["", ".development", ".production"].flatMap((mode) => [
  `.env${mode}`,
  `.env${mode}.local`,
])

export interface BranchValues {
  /**
   * What a branch runs with. Undefined for what this computer sets and production does not: the
   * branch starts without it, as its deployed preview does.
   */
  readonly values: Readonly<Record<string, string | undefined>>
  /** The variables the project declares that production has no value for, to tell the developer. */
  readonly absent: readonly string[]
}

/**
 * What a branch runs with on this computer: production's values, read from the project's source as
 * whoever runs this, and written nowhere. Never what this computer sets for `sixb dev`.
 */
export async function readBranchValues(root: string): Promise<BranchValues> {
  const config = await loadEnvConfig(root)
  if (!config?.source) {
    throw new SixbCliError(
      `[SixbDev] A branch runs with production's values, read from the project's source as you, and ${ENV_CONFIG_FILE} names none.`,
      {
        remediation:
          'Name it in sixb.env.ts, such as `source: doppler({ project: "shop" })` from @sixb/env-doppler, then run this again.',
      }
    )
  }

  const values = await config.source.read("prod").catch((error: unknown) => {
    throw new SixbCliError(`[SixbDev] Could not read production's values: ${errorMessage(error)}`, {
      cause: error,
      remediation: "Ask whoever manages the project's source for access to `prod`.",
    })
  })
  const declared = Object.keys(config.vars)
  const unset = [...declared, ...(await localNames(root))].map((name) => [name, undefined])

  return {
    values: { ...Object.fromEntries(unset), ...values },
    absent: missingEnvVars(config, values, "prod"),
  }
}

/** What this computer's `.env` files set for the project. What they set for Sixb stays. */
async function localNames(root: string): Promise<readonly string[]> {
  const files = await Promise.all(
    LOCAL_ENV_FILES.map(async (file) => {
      const path = join(root, file)
      return (await Bun.file(path).exists()) ? Object.keys(await readEnvFile(path)) : []
    })
  )
  return files.flat().filter((name) => name !== "NODE_ENV" && !name.startsWith("SIXB_"))
}
