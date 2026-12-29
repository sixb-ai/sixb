import { createHash, randomUUID } from "node:crypto"
import { createReadStream, rmSync } from "node:fs"
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative } from "node:path"
import type { ApiClient } from "./api-client"
import { asRecord, idSegment, isFileError } from "./commands/shared"
import { onInterrupt } from "./interrupt"
import { CliError, EXIT_API, fail } from "./output"

// A folder that holds an artifact's files, for `sixb artifacts pull` and `publish`. It remembers
// which artifact it holds, and at which revision, in a file of its own: a publish then updates
// that artifact, and is refused rather than write over what someone else changed meanwhile.

/** Where a folder keeps which artifact it holds. Its leading dot keeps it out of a publish. */
export const ARTIFACT_FOLDER_FILE = ".sixb-artifact.json"

/** Where files are downloaded to, inside the folder, before they are put in place. */
const STAGING_FOLDER = /^\.sixb-[\w-]+\.tmp$/

/**
 * The most files one version holds (`ARTIFACT_LIMITS.maxFiles` in `@sixb/core`): a folder with more
 * is refused before any is sent. The CLI imports no Sixb package, so it restates the API's
 * contract, and `tests/artifact-publish.test.ts` holds the two together.
 */
export const MAX_ARTIFACT_FILES = 500

/** A stored file as the API names it: what the CLI reads of it, and the rest passed back as it is. */
export interface StoredFile {
  readonly digest: string
  readonly sizeBytes: number
  readonly [key: string]: unknown
}

/** One file of a version, at its path in the artifact. */
export interface VersionFile {
  readonly path: string
  readonly file: StoredFile
}

/** One file of the artifact a folder holds: in the folder, or left in Sixb. */
export interface FolderFile extends VersionFile {
  /**
   * Left in Sixb, and kept by the folder's next publish: a video's recording, which may weigh
   * gigabytes and is worked around rather than edited, while a scene still plays it; and a file
   * under a name that starts with a dot, which a folder never publishes.
   */
  readonly remote?: true
}

/** The artifact a folder holds, as it was last pulled or published. */
export interface ArtifactFolder {
  readonly id: string
  readonly kind: string
  readonly version: number
  readonly revision: number
  readonly files: readonly FolderFile[]
}

/** A file on this computer, and its path in the artifact. */
export interface LocalFile {
  readonly path: string
  readonly source: string
  readonly sizeBytes: number
}

/** What the folder says it holds; undefined when it was neither pulled nor published. */
export async function readArtifactFolder(folder: string): Promise<ArtifactFolder | undefined> {
  const path = join(folder, ARTIFACT_FOLDER_FILE)
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    if (isFileError(error, "ENOENT")) return undefined
    throw error
  }

  let held: Record<string, unknown> = {}
  try {
    held = asRecord(JSON.parse(text))
  } catch {}
  const files = versionFiles(held.files)
  if (
    typeof held.id !== "string" ||
    typeof held.kind !== "string" ||
    typeof held.version !== "number" ||
    typeof held.revision !== "number" ||
    !files
  ) {
    fail(
      `'${shownPath(path)}' does not say which artifact this folder holds.`,
      "invalid_artifact_folder",
      "Pull the artifact to a new folder, or delete that file to publish this one as a new artifact."
    )
  }
  const { id, kind, version, revision } = held
  return { id, kind, version, revision, files }
}

async function writeArtifactFolder(folder: string, held: ArtifactFolder): Promise<void> {
  const { id, kind, version, revision, files } = held
  await writeFile(
    join(folder, ARTIFACT_FOLDER_FILE),
    `${JSON.stringify({ id, kind, version, revision, files }, null, 2)}\n`
  )
}

/** A path as a message names it: from where the command runs, when it is under it. */
export function shownPath(path: string): string {
  const here = relative(process.cwd(), path)
  if (here === "") return "."
  return here.startsWith("..") || isAbsolute(here) ? path : here
}

/**
 * Every file under the folder by its path in the artifact, sorted, without the names that start
 * with a dot. A link is refused: what it leads to may be outside the folder.
 */
export async function listFolder(folder: string): Promise<LocalFile[]> {
  const files: LocalFile[] = []
  const visit = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue

      const source = join(directory, entry.name)
      const path = `${prefix}${entry.name}`
      if (entry.isDirectory()) {
        await visit(source, `${path}/`)
        continue
      }
      if (entry.isSymbolicLink()) {
        fail(`'${shownPath(source)}' is a link. Put the file itself in the folder to publish it.`)
      }
      if (!entry.isFile()) continue
      if (files.length === MAX_ARTIFACT_FILES) {
        fail(
          `'${shownPath(folder)}' holds more than ${MAX_ARTIFACT_FILES} files, the most a version holds.`
        )
      }
      files.push({ path, source, sizeBytes: (await stat(source)).size })
    }
  }

  await visit(folder, "")
  return files.sort((left, right) => (left.path < right.path ? -1 : 1))
}

/** Whether a file on this computer holds the bytes of a stored one. */
export async function holdsFile(local: LocalFile, stored: StoredFile): Promise<boolean> {
  return local.sizeBytes === stored.sizeBytes && (await fileDigest(local.source)) === stored.digest
}

/** Whether a path has a name that starts with a dot, which a folder keeps out of a publish. */
export function isHidden({ path }: Pick<VersionFile, "path">): boolean {
  return path.split("/").some((name) => name.startsWith("."))
}

/** Whether a file is a video or a sound. */
export function isRecording({ file }: VersionFile): boolean {
  return typeof file.mediaType === "string" && /^(video|audio)\//.test(file.mediaType)
}

/** The files changed, added or removed in the folder since it was pulled or published. */
export async function changedFiles(folder: string, held: ArtifactFolder): Promise<string[]> {
  const local = new Map((await listFolder(folder)).map((file) => [file.path, file]))
  const changed: string[] = []
  for (const { path, file, remote } of held.files) {
    const found = local.get(path)
    if (!found && remote) continue
    if (!found || !(await holdsFile(found, file))) changed.push(path)
    local.delete(path)
  }
  return [...changed, ...local.keys()].sort()
}

/**
 * Makes the folder hold the artifact as `next` has it: fetches the files it lacks, but those
 * that stay in Sixb, and removes those of `present`, the files in it now, that `next` leaves out.
 * Every file is fetched and checked before the folder changes, so a download that fails leaves it
 * as it was. Returns what the folder then holds.
 */
export async function installFiles(
  api: ApiClient,
  folder: string,
  next: ArtifactFolder,
  present: readonly VersionFile[],
  onFile?: (done: number, total: number) => void
): Promise<ArtifactFolder> {
  const holds = new Map(present.map(({ path, file }) => [path, file.digest]))
  const files = next.files.map(({ path, file }): FolderFile => {
    const here = holds.get(path) === file.digest
    const recording = next.kind === "video" && isRecording({ path, file })
    const remote = !here && (recording || isHidden({ path }))
    return { path, file, ...(remote ? { remote } : {}) }
  })
  const missing = files.filter(
    ({ path, file, remote }) => !remote && holds.get(path) !== file.digest
  )
  for (const { path } of missing) checkVersionPath(path)

  const kept = new Set(files.filter(({ remote }) => !remote).map(({ path }) => path))
  const dropped = present.map(({ path }) => path).filter((path) => !kept.has(path))

  const staging = join(folder, `.sixb-${randomUUID()}.tmp`)
  const clear = onInterrupt(() => rmSync(staging, { recursive: true, force: true }))
  try {
    if (missing.length > 0) await mkdir(staging, { recursive: true })
    for (const [index, { path, file }] of missing.entries()) {
      onFile?.(index, missing.length)
      const staged = join(staging, String(index))
      await api.download(
        `/api/artifacts/${idSegment(next.id)}/versions/${next.version}/content`,
        staged,
        { path }
      )
      // The open version changes in place: a write since it was listed serves other bytes.
      if ((await fileDigest(staged)) !== file.digest) {
        throw new CliError(
          {
            code: "artifact_moved",
            message: `'${path}' changed while it was downloaded.`,
            hint: "Run the command again to get the artifact as it is now.",
          },
          EXIT_API
        )
      }
    }

    // First what goes: a file may have become a folder, or a folder a file.
    for (const path of dropped) await removeFile(folder, checkVersionPath(path))
    for (const [index, { path }] of missing.entries()) {
      const target = join(folder, path)
      await mkdir(dirname(target), { recursive: true })
      await rename(join(staging, String(index)), target)
    }
  } finally {
    clear()
    await rm(staging, { recursive: true, force: true })
  }

  const held = { ...next, files }
  await writeArtifactFolder(folder, held)
  return held
}

/** Removes a file of the folder, and the folders inside it that this leaves empty. */
async function removeFile(folder: string, path: string): Promise<void> {
  await rm(join(folder, path), { force: true })
  for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) {
    try {
      await rmdir(join(folder, parent))
    } catch {
      return
    }
  }
}

/** Removes what a pull that was killed left in the folder, and returns the names of the rest. */
export async function clearStaging(folder: string, names: readonly string[]): Promise<string[]> {
  const left = names.filter((name) => STAGING_FOLDER.test(name))
  for (const name of left) await rm(join(folder, name), { recursive: true, force: true })
  return names.filter((name) => !left.includes(name))
}

/** The files a version or a folder lists, or undefined when the value lists none. */
export function versionFiles(value: unknown): FolderFile[] | undefined {
  if (!Array.isArray(value)) return undefined

  const files: FolderFile[] = []
  for (const entry of value.map(asRecord)) {
    const file = asRecord(entry.file)
    const { digest, sizeBytes } = file
    if (typeof entry.path !== "string") return undefined
    if (typeof digest !== "string" || typeof sizeBytes !== "number") return undefined
    files.push({
      path: entry.path,
      file: { ...file, digest, sizeBytes },
      ...(entry.remote === true ? { remote: true } : {}),
    })
  }
  return files
}

/** The path a file on its own takes: a document's is its entry, any other keeps its name. */
export function singleFilePath(kind: string, source: string): string {
  if (kind !== "document") return basename(source)
  return /\.html?$/i.test(source) ? "document.html" : "document.md"
}

/** Refuses a path that would leave the folder, whatever the API answers. */
function checkVersionPath(path: string): string {
  const inside =
    !path.startsWith("/") &&
    !path.includes("\\") &&
    path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")
  if (!inside) fail(`The artifact lists a file at '${path}', outside its folder.`, "invalid_path")
  return path
}

async function fileDigest(path: string): Promise<string> {
  const hash = createHash("sha256")
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
  return `sha256:${hash.digest("hex")}`
}
