import { join } from "node:path"
import type { EnvConfig } from "@sixb/core/env"
import { ENV_CONFIG_FILE, loadEnvConfig, missingEnvVars } from "./env-config"
import { readEnvFile } from "./env-file"
import { errorMessage, SixbCliError } from "./errors"

/** Where a project without a source keeps what its branches run with. Git ignores it. */
export const PREVIEW_ENV_FILE = ".env.preview"

const HOW = `Give the source in ${ENV_CONFIG_FILE} a \`preview\` environment or, without a source, write ${PREVIEW_ENV_FILE}. It holds production's database address without its user, and what the branch may use of the rest.`

/** The files Bun fills a process's environment from, here as it starts and in what it starts. */
const LOCAL_ENV_FILES = ["", ".development", ".production"].flatMap((mode) => [
  `.env${mode}`,
  `.env${mode}.local`,
])

/** What a branch runs with, and what it runs without: declared, or in this computer's `.env`. */
export interface PreviewValues {
  readonly values: Readonly<Record<string, string>>
  readonly absent: readonly string[]
}

/**
 * The project's `preview` values: from its source, read as whoever runs this, or from
 * `.env.preview`. Never from production, and written nowhere.
 *
 * A variable they lack is blank, not left out: the branch's process loads the project's `.env` files
 * too, and would run on `sixb dev`'s value without a word.
 */
export async function readPreviewValues(root: string): Promise<PreviewValues> {
  const config = await loadEnvConfig(root)
  const values = config?.source
    ? await config.source.read("preview").catch((error: unknown) => {
        throw new SixbCliError(
          `[SixbDev] Could not read the project's preview values: ${errorMessage(error)}`,
          { cause: error, remediation: HOW }
        )
      })
    : await previewFile(root)

  if (!values || Object.keys(values).length === 0) {
    throw new SixbCliError("[SixbDev] A branch runs with the project's preview values: none yet.", {
      remediation: HOW,
    })
  }

  const vars: EnvConfig["vars"] = config?.vars ?? {}
  const local = (await localNames(root)).filter((name) => !(name in vars) && !values[name])
  const blank = Object.fromEntries([...Object.keys(vars), ...local].map((name) => [name, ""]))
  const declared = config ? missingEnvVars(config, values, "preview") : []
  return { values: { ...blank, ...values }, absent: [...declared, ...local] }
}

/** What this computer's `.env` files set for the project. What they set for Sixb stays. */
async function localNames(root: string): Promise<readonly string[]> {
  const files = await Promise.all(
    LOCAL_ENV_FILES.map(async (file) => {
      const path = join(root, file)
      return (await Bun.file(path).exists()) ? Object.keys(await readEnvFile(path)) : []
    })
  )
  const names = new Set(files.flat())
  return [...names].filter((name) => name !== "NODE_ENV" && !name.startsWith("SIXB_"))
}

async function previewFile(root: string): Promise<Readonly<Record<string, string>> | null> {
  const path = join(root, PREVIEW_ENV_FILE)
  return (await Bun.file(path).exists()) ? readEnvFile(path) : null
}
