import { mkdir, readdir, stat } from "node:fs/promises"
import { basename, resolve } from "node:path"
import type { ApiClient } from "../api-client"
import { enumValue, integerInRange, parseCommandArgs } from "../arguments"
import {
  type ArtifactFolder,
  changedFiles,
  holdsFile,
  installFiles,
  type LocalFile,
  listFolder,
  readArtifactFolder,
  singleFilePath,
  type VersionFile,
  versionFiles,
} from "../artifact-folder"
import { CliError, EXIT_API, fail, statusLine, writeJson } from "../output"
import { uploadFile } from "../upload"
import { asRecord, idSegment, isFileError } from "./shared"

// `sixb artifacts publish` and `pull`: a folder on this computer as an artifact, and back. The API
// checks every version whole; these commands send only what changed, and keep the folder in step
// with what the artifact holds.

/** The kinds an artifact may be: `ARTIFACT_KINDS` in `@sixb/core`, which a test holds this to. */
export const ARTIFACT_KINDS = [
  "document",
  "sheet",
  "slides",
  "page",
  "canvas",
  "video",
  "file",
] as const

/** The kinds several people edit at once, whose updates merge instead of being refused. */
const MERGED_KINDS: readonly string[] = ["document", "canvas", "video"]

/** How many files are sent at once. */
const UPLOADS_AT_ONCE = 4

/** An artifact as the API answers it, and what the caller may do with it. */
interface ArtifactState {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly latestVersion: number
  readonly access?: string
}

/** What a publish writes: a new artifact, or one from the revision its files were made from. */
type PublishTarget =
  | { readonly kind: string; readonly title: string }
  | {
      readonly artifact: ArtifactState
      readonly title: string
      readonly baseRevision: number
      /** The files of that revision, when the folder holds them: those unchanged are not sent. */
      readonly held: readonly VersionFile[]
    }

/**
 * Publishes a folder or a file: as a new artifact with --kind and --title, or as an update to the
 * artifact the folder holds. The folder then holds what the artifact does, merged when others
 * changed it meanwhile.
 */
export async function publishArtifact(api: ApiClient, args: readonly string[]): Promise<void> {
  const { positionals, options } = parseCommandArgs(
    args,
    { "--kind": "string", "--title": "string", "--id": "string", "--revision": "string" },
    "artifacts publish",
    1
  )
  const source = resolve(positionals[0] ?? "")
  const kind = options["--kind"] && enumValue("--kind", options["--kind"], ARTIFACT_KINDS)
  const title = options["--title"]?.trim()
  const id = options["--id"]?.trim()
  const revision =
    options["--revision"] === undefined
      ? undefined
      : integerInRange("--revision", options["--revision"], 1, Number.MAX_SAFE_INTEGER)

  const folder = (await isFolder(source)) ? source : undefined
  const held = folder ? await readArtifactFolder(folder) : undefined
  const target = await publishTarget(api, { kind, title, id, revision, held })

  const files = folder ? await listFolder(folder) : [await singleFile(source, kindOf(target))]
  if (files.length === 0) fail(`'${source}' holds no files to publish.`)

  const sent = await storeFiles(api, files, "held" in target ? target.held : [])
  const content = { kind: kindOf(target), title: target.title, files: sent }
  const answer = asRecord(
    "artifact" in target
      ? await updateArtifact(api, target, content)
      : await api.post("/api/artifacts", content)
  )

  // It is published by now: what follows never reads as a publish that failed, which would be run
  // again.
  const published = publishedVersion(answer)
  const merged = answer.merged === true
  const warnings = Array.isArray(answer.warnings) ? [...answer.warnings] : []
  if (folder) {
    const kept = await keepFolder(api, folder, published, sent)
    if (kept) warnings.push(kept)
  }

  return writeJson({
    id: published.id,
    kind: published.kind,
    title: published.title,
    version: published.version,
    revision: published.revision,
    created: !("artifact" in target),
    ...(merged ? { merged: true } : {}),
    warnings,
  })
}

/**
 * Downloads an artifact's latest version into a folder, to read or to change and publish again. A
 * folder that holds it already is brought up to date, unless it has changes a pull would lose.
 */
export async function pullArtifact(api: ApiClient, args: readonly string[]): Promise<void> {
  const { positionals, options } = parseCommandArgs(
    args,
    { "--discard": "boolean" },
    "artifacts pull",
    2
  )
  const id = positionals[0]?.trim() ?? ""
  const folder = resolve(positionals[1] ?? "")

  const held = await pulledBefore(folder, id, options["--discard"] === true)
  const artifact = await readArtifact(api, id)
  const version = asRecord(
    await api.get(`/api/artifacts/${idSegment(id)}/versions/${artifact.latestVersion}`)
  )
  const next = { ...folderState({ ...version, kind: artifact.kind }), id: artifact.id }

  await mkdir(folder, { recursive: true })
  const progress = statusLine()
  try {
    await installFiles(api, folder, next, held, (done, total) =>
      progress.show(`Downloading… ${done} of ${total} files`)
    )
  } finally {
    progress.clear()
  }

  return writeJson({
    id: artifact.id,
    kind: artifact.kind,
    title: artifact.title,
    version: next.version,
    revision: next.revision,
    access: artifact.access,
    folder,
    files: next.files.map(({ path }) => path),
  })
}

/** The artifact to update, by the folder or --id, or the new one --kind and --title describe. */
async function publishTarget(
  api: ApiClient,
  input: {
    readonly kind?: string
    readonly title?: string
    readonly id?: string
    readonly revision?: number
    readonly held?: ArtifactFolder
  }
): Promise<PublishTarget> {
  const { kind, title, held } = input
  if (held && input.id && input.id !== held.id) {
    fail(`This folder holds artifact '${held.id}', not '${input.id}'.`)
  }

  const id = held?.id ?? input.id
  if (!id) {
    if (input.revision !== undefined) fail("--revision is for an update: pass --id with it.")
    if (!kind) {
      fail(
        "artifacts publish requires --kind and --title for a new artifact.",
        "invalid_arguments",
        "To update one, run `sixb artifacts pull <artifact-id> <folder>` and publish that folder."
      )
    }
    if (!title) fail("artifacts publish requires --title for a new artifact.")
    return { kind, title }
  }

  const baseRevision = held?.revision ?? input.revision
  if (baseRevision === undefined) {
    fail(
      "artifacts publish --id requires --revision, the revision your files were made from.",
      "invalid_arguments",
      `Or run \`sixb artifacts pull ${id} <folder>\`, change its files, and publish that folder.`
    )
  }

  const artifact = await readArtifact(api, id)
  if (artifact.access === "read") {
    fail(`You can read artifact '${id}', but not change it.`, "not_allowed")
  }
  if (kind && kind !== artifact.kind) {
    fail(`Artifact '${id}' is a ${artifact.kind}, and an update keeps its kind.`)
  }
  return { artifact, title: title || artifact.title, baseRevision, held: held?.files ?? [] }
}

function kindOf(target: PublishTarget): string {
  return "artifact" in target ? target.artifact.kind : target.kind
}

/** Each file as the API stores it: one the artifact holds already is not sent again. */
async function storeFiles(
  api: ApiClient,
  files: readonly LocalFile[],
  held: readonly VersionFile[]
): Promise<VersionFile[]> {
  const known = new Map(held.map(({ path, file }) => [path, file]))
  const stored: VersionFile[] = []
  const waiting = [...files.entries()]
  const progress = statusLine()
  let done = 0

  const work = async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) {
      const [index, file] = next
      const same = known.get(file.path)
      const ref = same && (await holdsFile(file, same)) ? same : await uploadFile(api, file.source)
      const [entry] = versionFiles([{ path: file.path, file: ref }]) ?? []
      if (!entry) throw unreadable("the file it stored")

      stored[index] = entry
      done += 1
      progress.show(`Uploading… ${done} of ${files.length} files`)
    }
  }

  try {
    await Promise.all(Array.from({ length: Math.min(UPLOADS_AT_ONCE, files.length) }, work))
  } finally {
    // One that failed ends the publish: the others take no more files.
    waiting.length = 0
    progress.clear()
  }
  return stored
}

/**
 * Brings the folder to the revision just published, with what others wrote when it was merged. A
 * failure is a warning: the folder then stays at the revision it held, and its next publish is
 * merged from there, or refused.
 */
async function keepFolder(
  api: ApiClient,
  folder: string,
  published: PublishedVersion,
  sent: readonly VersionFile[]
): Promise<{ readonly code: string; readonly message: string } | undefined> {
  try {
    await installFiles(api, folder, published, sent)
    return undefined
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return {
      code: "folder_not_updated",
      message: `It is published, but the folder could not be brought up to date: ${reason} Pull it to a new folder before you change it again.`,
    }
  }
}

/**
 * What a folder to pull into holds already: nothing, or the artifact at an earlier pull. Any other
 * folder with files in it, and changes not published yet, are refused rather than lost.
 */
async function pulledBefore(
  folder: string,
  id: string,
  discard: boolean
): Promise<readonly VersionFile[]> {
  let names: string[]
  try {
    names = await readdir(folder)
  } catch (error) {
    if (isFileError(error, "ENOENT")) return []
    if (isFileError(error, "ENOTDIR")) fail(`'${folder}' is a file, not a folder.`)
    throw error
  }

  const held = await readArtifactFolder(folder)
  if (!held) {
    if (names.length > 0) fail(`'${folder}' holds other files. Pull into a new folder.`)
    return []
  }
  if (held.id !== id) fail(`'${folder}' holds artifact '${held.id}'. Pull into another folder.`)

  const changed = await changedFiles(folder, held)
  if (changed.length === 0) return held.files
  if (!discard) {
    fail(
      `'${folder}' has changes that are not published: ${changed.join(", ")}.`,
      "unpublished_changes",
      "Publish the folder, pull into another one, or pass --discard to lose the changes."
    )
  }
  // What is there now, by its path alone: each changed file is fetched again, and an added one goes.
  const unchanged = held.files.filter(({ path }) => !changed.includes(path))
  return [
    ...unchanged,
    ...changed.map((path) => ({ path, file: { digest: "changed", sizeBytes: 0 } })),
  ]
}

async function readArtifact(api: ApiClient, id: string): Promise<ArtifactState> {
  const answer = asRecord(await api.get(`/api/artifacts/${idSegment(id)}`))
  const { kind, title, latestVersion } = asRecord(answer.artifact)
  if (typeof kind !== "string" || typeof title !== "string" || typeof latestVersion !== "number") {
    throw unreadable("the artifact")
  }
  return {
    id,
    kind,
    title,
    latestVersion,
    ...(typeof answer.access === "string" ? { access: answer.access } : {}),
  }
}

type PublishedVersion = ArtifactFolder & { readonly title: string }

function publishedVersion(answer: Record<string, unknown>): PublishedVersion {
  const artifact = asRecord(answer.artifact)
  const version = asRecord(answer.version)
  if (typeof version.title !== "string") throw unreadable("what was published")
  return { ...folderState({ ...version, kind: artifact.kind }), title: version.title }
}

function folderState(version: Record<string, unknown>): ArtifactFolder {
  const { artifactId, kind, version: number, revision } = version
  const files = versionFiles(version.files)
  if (
    typeof artifactId !== "string" ||
    typeof kind !== "string" ||
    typeof number !== "number" ||
    typeof revision !== "number" ||
    !files
  ) {
    throw unreadable("the version")
  }
  return { id: artifactId, kind, version: number, revision, files }
}

/**
 * Writes the update. When the artifact moved on since, one whose kind merges is sent again with the
 * files it was made from: only then, so an instance that does not know them yet, older than this
 * CLI, still takes an update nobody raced.
 */
async function updateArtifact(
  api: ApiClient,
  target: Extract<PublishTarget, { readonly artifact: unknown }>,
  content: { readonly kind: string; readonly title: string; readonly files: readonly VersionFile[] }
): Promise<unknown> {
  const route = `/api/artifacts/${idSegment(target.artifact.id)}/content`
  const update = { ...content, baseRevision: target.baseRevision }
  try {
    return await api.putJson(route, update)
  } catch (error) {
    if (!isMoved(error)) throw error
    if (!MERGED_KINDS.includes(content.kind) || target.held.length === 0) {
      throw movedError(error, target.artifact.id)
    }

    return await api
      .putJson(route, { ...update, baseFiles: target.held })
      .catch((failed: unknown) => {
        const unknown = failed instanceof CliError && failed.body.status === 400
        throw unknown || isMoved(failed) ? movedError(error, target.artifact.id) : failed
      })
  }
}

function isMoved(error: unknown): error is CliError {
  return error instanceof CliError && error.body.code === "artifact_moved"
}

/** The API's refusal of an update whose artifact moved on, with what to do about it. */
function movedError(error: CliError, id: string): CliError {
  return new CliError(
    {
      ...error.body,
      hint: `Nothing was published. Run \`sixb artifacts pull ${id} <another-folder>\`, make your changes there, and publish that folder.`,
    },
    error.exitCode
  )
}

async function isFolder(source: string): Promise<boolean> {
  const info = await stat(source).catch((error: unknown) => {
    if (isFileError(error, "ENOENT")) fail(`There is no file or folder at '${source}'.`)
    throw error
  })
  return info.isDirectory()
}

async function singleFile(source: string, kind: string): Promise<LocalFile> {
  const { size } = await stat(source)
  return { path: singleFilePath(kind, basename(source)), source, sizeBytes: size }
}

function unreadable(what: string): CliError {
  return new CliError(
    {
      code: "invalid_api_response",
      message: `The Sixb API described ${what} in a way the CLI does not know.`,
    },
    EXIT_API
  )
}
