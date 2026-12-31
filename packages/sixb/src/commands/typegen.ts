import { dirname, resolve } from "node:path"
import { closeProject } from "../lib/close-project"
import { assertDeclaredEnv } from "../lib/env-config"
import { loadSixbFromEntry } from "../lib/loadSixb"
import { configSetsUsers, generateProjectTypes, generateUserAttributeTypes } from "../lib/typegen"
import { renderStatic, typegenView, withTask } from "../ui"

export interface TypegenOptions {
  entry?: string
}

export async function runTypegen(options: TypegenOptions = {}) {
  const entry = resolve(options.entry ?? "sixb.config.ts")
  const ontology = await withTask("typegen", "Generating types", () =>
    generateProjectTypes({ entry })
  )
  const path = dirname(ontology.path)
  const objectTypes = ontology.entries.length

  if (!(await configSetsUsers(entry))) {
    const { skipped, written } = ontology
    await renderStatic(typegenView({ path, objectTypes, userAttributes: 0, skipped, written }))
    return
  }

  await assertDeclaredEnv(dirname(entry))
  const sixb = await withTask("typegen", "Loading project", () => loadSixbFromEntry(entry))

  try {
    const attributesWritten = await generateUserAttributeTypes(entry, sixb)
    await renderStatic(
      typegenView({
        path,
        objectTypes,
        userAttributes: sixb.definitions.userAttributes.list().length,
        skipped: false,
        written: ontology.written || attributesWritten,
      })
    )
  } finally {
    await closeProject(sixb)
  }
  process.exit(process.exitCode ?? 0)
}
