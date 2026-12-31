import { mkdir, readdir, readFile, stat } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import type { ApiClient } from "../api-client"
import { enumValue, integerInRange, parseCommandArgs } from "../arguments"
import {
  ARTIFACT_FOLDER_FILE,
  type ArtifactFolder,
  changedFiles,
  clearStaging,
  type FolderFile,
  holdsFile,
  installFiles,
  isHidden,
  isRecording,
  type LocalFile,
  listFolder,
  readArtifactFolder,
  shownPath,
  singleFilePath,
  type VersionFile,
  versionFiles,
} from "../artifact-folder"
import { type ArtifactCheck, checkArtifact, checkFailure } from "../check"
import { CliError, EXIT_API, fail, statusLine, writeJson } from "../output"
import { uploadFile } from "../upload"
import { asRecord, asRecords, idSegment, isFileError, readJson, versionOption } from "./shared"

// `sixb artifacts publish`, `pull` and `check`: a folder on this computer as an artifact, back, and
// what its reader sees. The API validates every version whole; these commands send only what
// changed, keep the folder in step with what the artifact holds, and look at what was published.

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

/**
 * The kinds several people edit at once, whose updates merge instead of being refused:
 * `keepsDocument` in `@sixb/core`, which a test holds this to.
 */
export const MERGED_KINDS: readonly string[] = ["document", "canvas", "video"]

/** How many files are sent at once. */
const UPLOADS_AT_ONCE = 4

/** An artifact as the API answers it, and what the caller may do with it. */
interface ArtifactState {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly latestVersion: number
  readonly access?: string
  /** Whether anyone with a link to it may view it, told to whoever may change it. */
  readonly linked: boolean
}

/** What a publish writes: a new artifact, or one from the revision its files were made from. */
type PublishTarget =
  | { readonly kind: string; readonly title: string }
  | {
      readonly artifact: ArtifactState
      readonly title: string
      readonly baseRevision: number
      /** The files of that revision, when the folder holds them: those unchanged are not sent. */
      readonly held: readonly FolderFile[]
    }

/**
 * Publishes a folder or a file: as a new artifact with --kind and --title, or as an update to the
 * artifact the folder holds. The folder then holds what the artifact does, merged when others
 * changed it meanwhile, and what was published is checked in a browser unless --no-check.
 */
export async function publishArtifact(api: ApiClient, args: readonly string[]): Promise<void> {
  const { positionals, options } = parseCommandArgs(
    args,
    {
      "--kind": "string",
      "--title": "string",
      "--id": "string",
      "--revision": "string",
      "--attach": "strings",
      "--no-check": "boolean",
    },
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
  if (files.length === 0) fail(`'${shownPath(source)}' holds no files to publish.`)

  const paths = new Set(files.map(({ path }) => path))
  const attached = await attachments(options["--attach"] ?? [], paths)
  for (const { path } of attached) paths.add(path)
  const before = "held" in target ? target.held : []
  const kept = await keptInSixb(files, before, paths)

  const sent = await storeFiles(api, files, before)
  const content = {
    kind: kindOf(target),
    title: target.title,
    files: [...sent, ...attached, ...kept],
  }
  const answer = asRecord(
    "artifact" in target
      ? await updateArtifact(api, target, content)
      : await api.post("/api/artifacts", content)
  )

  // It is published by now: what follows never reads as a publish that failed, which would be run
  // again.
  const published = publishedVersion(answer)
  const warnings: unknown[] = Array.isArray(answer.warnings) ? [...answer.warnings] : []
  const holds = folder ? await keepFolder(api, folder, published, sent) : undefined
  if (holds && "code" in holds) warnings.push(holds)

  const result = {
    id: published.id,
    address: `artifact:${published.id}`,
    kind: published.kind,
    title: published.title,
    version: published.version,
    revision: published.revision,
    created: !("artifact" in target),
    ...(answer.merged === true ? { merged: true } : {}),
  }
  // Said at once to whoever runs this for its output: the check may outlast their wait for it, and
  // the result may go to a file or another command.
  if (!process.stderr.isTTY) process.stderr.write(`${JSON.stringify({ published: result })}\n`)
  if (options["--no-check"] === true) return writeJson({ ...result, warnings })

  const check = await checkArtifact(api, {
    id: published.id,
    version: published.version,
    ...(folder && holds && "files" in holds
      ? { recordings: localRecordings(folder, holds.files) }
      : {}),
  }).catch(checkFailure)
  const seen = check?.status === "checked" ? check.warnings : []
  return writeJson({
    ...result,
    ...(check ? { check: checkSummary(check) } : {}),
    warnings: [...warnings, ...seen],
  })
}

/** Opens a version in a browser here, and prints what its reader would find wrong. */
export async function checkPublished(api: ApiClient, args: readonly string[]): Promise<void> {
  const { positionals, options } = parseCommandArgs(
    args,
    { "--version": "string" },
    "artifacts check",
    1
  )
  const id = positionals[0]?.trim() ?? ""
  const version = versionOption(options["--version"], "artifacts check")

  const check = await checkArtifact(api, { id, version })
  if (!check) {
    return writeJson({ id, status: "skipped", reason: "Sixb draws this kind itself", warnings: [] })
  }
  return writeJson({
    id,
    ...checkSummary(check),
    warnings: check.status === "checked" ? check.warnings : [],
  })
}

/** A check without its warnings, which are listed with any others. */
function checkSummary(check: ArtifactCheck) {
  if (check.status === "skipped") return check
  const { status, revision, pictures, look } = check
  return { status, revision, pictures, look }
}

/** The videos and sounds that are in the folder, by path. */
function localRecordings(folder: string, files: readonly FolderFile[]): Map<string, string> {
  const here = files.filter((file) => !file.remote && isRecording(file))
  return new Map(here.map(({ path }) => [path, join(folder, path)]))
}

/**
 * The conversation's files that --attach names, each as `<path>=<key>`: Sixb holds them already, so
 * a recording of gigabytes joins the artifact without passing through this computer.
 */
async function attachments(
  asked: readonly string[],
  taken: ReadonlySet<string>
): Promise<VersionFile[]> {
  if (asked.length === 0) return []

  const manifest = process.env.SIXB_ATTACHMENTS
  if (!manifest) fail("--attach is for an Agent's run, whose conversation has attachments.")
  const listed = asRecords(asRecord(await readJson(manifest)).attachments)

  return asked.map((each) => {
    const at = each.lastIndexOf("=")
    const [path, key] = [each.slice(0, at).trim(), each.slice(at + 1).trim()]
    if (at < 1 || !path || !key) fail(`--attach takes <path>=<key>, not '${each}'.`)
    if (taken.has(path))
      fail(`'${path}' is in the folder already: attach '${key}' at another path.`)

    const found = listed.find((attachment) => attachment.key === key)
    if (!found) {
      fail(
        `'${key}' is not an attachment of this conversation.`,
        "invalid_arguments",
        "$SIXB_ATTACHMENTS lists each one with its key."
      )
    }
    const [file] = versionFiles([{ path, file: found.fileRef }]) ?? []
    if (!file) throw unreadable(`the attachment '${key}'`)
    return file
  })
}

/**
 * What a pull left in Sixb that an update keeps: a file under a name that starts with a dot, and a
 * video's recording while its HTML still names it. One no scene names any more goes, as a file
 * deleted from the folder does. A scene may write a path from its own folder or from the video's,
 * so the recording's file name is what is looked for: at worst, one too many is kept.
 */
async function keptInSixb(
  files: readonly LocalFile[],
  held: readonly FolderFile[],
  taken: ReadonlySet<string>
): Promise<VersionFile[]> {
  const remote = held.filter((file) => file.remote && !taken.has(file.path))
  if (remote.length === 0) return []

  const pages = files.filter(({ path }) => /\.html?$/i.test(path))
  const html = (await Promise.all(pages.map(({ source }) => readFile(source, "utf8")))).join("\n")
  const named = ({ path }: VersionFile) =>
    [basename(path), encodeURI(basename(path))].some(
      (written) => html.includes(written) || html.includes(written.replaceAll("&", "&amp;"))
    )
  return remote
    .filter((file) => isHidden(file) || named(file))
    .map(({ path, file }) => ({ path, file }))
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
  const { threadId } = asRecord(version.origin)
  const thread = process.env.SIXB_THREAD_ID?.trim()

  await mkdir(folder, { recursive: true })
  const progress = statusLine()
  let holds: ArtifactFolder
  try {
    holds = await installFiles(api, folder, next, held, (done, total) =>
      progress.show(`Downloading… ${done} of ${total} files`)
    )
  } finally {
    progress.clear()
  }

  const paths = (remote: boolean) =>
    holds.files.filter((file) => (file.remote === true) === remote).map(({ path }) => path)
  const inSixb = paths(true)
  return writeJson({
    id: artifact.id,
    address: `artifact:${artifact.id}`,
    kind: artifact.kind,
    title: artifact.title,
    version: next.version,
    revision: next.revision,
    access: artifact.access,
    ...(artifact.linked ? { linked: true } : {}),
    // Last written outside the conversation that pulls it, most often by a person.
    ...(thread && threadId !== thread ? { edited: true } : {}),
    folder,
    files: paths(false),
    ...(inSixb.length > 0 ? { recordings: inSixb } : {}),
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

  const artifact = await readArtifact(api, id).catch((error: unknown) => {
    const gone = held && error instanceof CliError && error.body.status === 404
    if (!gone) throw error
    throw withHint(
      error,
      `It was deleted, or is no longer shared with you. To publish this folder as a new artifact, delete its ${ARTIFACT_FOLDER_FILE} and pass --kind and --title.`
    )
  })
  if (artifact.access === "read") {
    fail(`You can read artifact '${id}', but not change it.`, "not_allowed")
  }
  if (kind && kind !== artifact.kind) {
    fail(`Artifact '${id}' is a ${artifact.kind}, and an update keeps its kind.`)
  }
  // Said of a new artifact, in a folder copied from another's: it would replace that one.
  if (held && kind && title && title !== artifact.title) {
    fail(
      `This folder holds artifact '${id}', titled '${artifact.title}': publishing it as '${title}' would replace it.`,
      "invalid_arguments",
      `To update or rename that artifact, leave out --kind. To publish the folder as a new one, delete its ${ARTIFACT_FOLDER_FILE} first.`
    )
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
): Promise<ArtifactFolder | { readonly code: string; readonly message: string }> {
  try {
    return await installFiles(api, folder, published, sent)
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
    names = await clearStaging(folder, await readdir(folder))
  } catch (error) {
    if (isFileError(error, "ENOENT")) return []
    if (isFileError(error, "ENOTDIR")) fail(`'${shownPath(folder)}' is a file, not a folder.`)
    throw error
  }

  const held = await readArtifactFolder(folder)
  if (!held) {
    if (names.length > 0) fail(`'${shownPath(folder)}' holds other files. Pull into a new folder.`)
    return []
  }
  if (held.id !== id)
    fail(`'${shownPath(folder)}' holds artifact '${held.id}'. Pull into another folder.`)

  const changed = await changedFiles(folder, held)
  const here = held.files.filter(({ remote }) => !remote)
  if (changed.length === 0) return here
  if (!discard) {
    fail(
      `'${shownPath(folder)}' has changes that are not published: ${changed.join(", ")}.`,
      "unpublished_changes",
      "Publish the folder, pull into another one, or pass --discard to lose the changes."
    )
  }
  // What is there now, by its path alone: each changed file is fetched again, and an added one goes.
  const unchanged = here.filter(({ path }) => !changed.includes(path))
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
    linked: answer.linked === true,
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
      .putJson(route, {
        ...update,
        baseFiles: target.held.map(({ path, file }) => ({ path, file })),
      })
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
  return withHint(
    error,
    `Nothing was published. Run \`sixb artifacts pull ${id} <another-folder>\`, make your changes there, and publish that folder.`
  )
}

function withHint(error: CliError, hint: string): CliError {
  return new CliError({ ...error.body, hint }, error.exitCode)
}

async function isFolder(source: string): Promise<boolean> {
  const info = await stat(source).catch((error: unknown) => {
    if (isFileError(error, "ENOENT")) fail(`There is no file or folder at '${shownPath(source)}'.`)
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
