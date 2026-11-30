import { access, cp, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"

export interface ScaffoldProjectResult {
  name: string
  targetDir: string
}

/** Copies the template into `directory`, which must be empty or missing, named after it. */
export async function scaffoldProject(directory: string): Promise<ScaffoldProjectResult> {
  const targetDir = resolve(directory)
  await prepareTargetDirectory(targetDir)
  await cp(await findTemplateDir(), targetDir, { recursive: true })
  // Kept under other names in the package: npm drops `.gitignore`, and a `tsconfig.json` would
  // replace the repository's own config for the template's files.
  await rename(join(targetDir, "gitignore"), join(targetDir, ".gitignore"))
  await rename(join(targetDir, "tsconfig.scaffold.json"), join(targetDir, "tsconfig.json"))

  const name = basename(targetDir)
  await rewritePackageJson(targetDir, name)
  await rewriteProjectId(targetDir, name)
  return { name, targetDir }
}

async function prepareTargetDirectory(targetDir: string): Promise<void> {
  let entries: string[]
  try {
    entries = await readdir(targetDir)
  } catch (error) {
    if (isMissingPathError(error)) {
      await mkdir(targetDir, { recursive: true })
      return
    }
    throw error
  }

  if (entries.length > 0) {
    throw new Error(`Target directory is not empty: ${targetDir}`)
  }
}

async function findTemplateDir(): Promise<string> {
  const candidates = [join(import.meta.dir, "template"), resolve(import.meta.dir, "../template")]

  for (const candidate of candidates) {
    try {
      await access(candidate)
      return candidate
    } catch {}
  }

  throw new Error("Could not find the create-sixb template files.")
}

async function rewritePackageJson(targetDir: string, projectName: string): Promise<void> {
  const packageJsonPath = join(targetDir, "package.json")
  const packageJson = JSON.parse(await readFile(packageJsonPath, "utf8")) as {
    name?: string
  }

  packageJson.name = projectName

  await writeFile(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`)
}

async function rewriteProjectId(targetDir: string, projectName: string): Promise<void> {
  const configPath = join(targetDir, "sixb.config.ts")
  const configSource = await readFile(configPath, "utf8")
  const updatedConfig = configSource.replace(
    /const projectId = "[^"]+"/,
    `const projectId = ${JSON.stringify(projectName)}`
  )

  if (updatedConfig === configSource) {
    throw new Error("Could not set the project id in sixb.config.ts.")
  }
  await writeFile(configPath, updatedConfig)
}

function isMissingPathError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}
