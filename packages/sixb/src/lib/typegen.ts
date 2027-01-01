import { dirname, resolve } from "node:path"
import {
  generateOntologyTypeManifest,
  writeUserAttributeTypes,
} from "@sixb/core/internal/bootstrap"
import type { LoadedSixbHost } from "./loadSixb"

export interface GenerateProjectTypesOptions {
  readonly entry?: string
}

/** Types what the project's `ontology/` defines. It loads those modules only, never the config. */
export async function generateProjectTypes(options: GenerateProjectTypesOptions = {}) {
  const entry = resolve(options.entry ?? "sixb.config.ts")
  const projectRoot = dirname(entry)
  return generateOntologyTypeManifest({ projectRoot })
}

/** Types the user attributes the config declares, once it is loaded. Resolves whether they changed. */
export function generateUserAttributeTypes(entry: string, sixb: LoadedSixbHost): Promise<boolean> {
  return writeUserAttributeTypes({
    projectRoot: dirname(entry),
    attributes: sixb.definitions.userAttributes.list(),
  })
}

/**
 * Whether the config sets `users`, read from its source. Loading a config takes the environment the
 * project runs with, which a type check in CI often lacks, so `sixb typegen` does it only for this.
 */
export async function configSetsUsers(entry: string): Promise<boolean> {
  const config = Bun.file(entry)
  if (!(await config.exists())) return false

  // Compiled first, which drops the comments. An import that names something `users` sets nothing.
  const transpiler = new Bun.Transpiler({ loader: entry.endsWith("x") ? "tsx" : "ts" })
  const source = transpiler.transformSync(await config.text()).replace(/^import\b[^;]*;/gm, "")
  return /[{,]\s*(["']?)users\1\s*[:,}]/.test(source)
}
