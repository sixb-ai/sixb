import { spawn } from "node:child_process"
import { rmSync } from "node:fs"
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, relative } from "node:path"
import type { ApiClient } from "../api-client"
import { asRecord, idSegment } from "../commands/shared"
import { onInterrupt } from "../interrupt"
import { CliError, statusLine } from "../output"
import browserScript from "./browser.cjs" with { type: "text" }
import { serveFrame } from "./frame-server"
import videoScript from "./hyperframes.cjs" with { type: "text" }
import {
  type CheckWarning,
  type PagesLayout,
  type PagesReport,
  pagesLook,
  pagesWarnings,
} from "./layout"
import { layoutProbe } from "./layout-probe"
import { mediaProbe } from "./media-probe"
import pagesScript from "./pages.cjs" with { type: "text" }
import {
  mediaInstants,
  playingAt,
  type VideoReport,
  videoCheckWarnings,
  videoInstants,
  videoLook,
} from "./video"

// `sixb artifacts check`, which a publish runs too: opens a version as its reader sees it in a
// headless browser on this computer, pictures it, and says what a reader would find wrong. The API
// serves the version's own frame and says what to look at (`POST …/check`); a browser script looks,
// in a Node.js process of its own, since Playwright does not run in Bun and a page may never yield;
// and this module says what was seen. A check never fails a publish: one that cannot run says why.

/** What was seen of a version, or why it was not looked at. */
export type ArtifactCheck =
  | {
      readonly status: "checked"
      readonly revision: number
      /** The folder its pictures are in. */
      readonly pictures: string
      /** What each picture is, and what to do next. */
      readonly look: string
      readonly warnings: readonly CheckWarning[]
    }
  | { readonly status: "skipped"; readonly reason: string }

/** How long the browser has: a deck of 100 slides in two themes, or a page at two widths. */
const PAGES_DEADLINE_MS = 90_000
/** HyperFrames checks the whole video, then takes a frame of each scene's start, middle and end. */
const VIDEO_DEADLINE_MS = 200_000
/** What a script is given to stop by itself, past its deadline, before it is killed. */
const GRACE_MS = 15_000
/** What it then has to take its browser with it: killed outright, it would leave one running. */
const STOP_MS = 3_000
/** How long a video's files may take to arrive before it is checked without the rest. */
const FETCH_MS = 60_000
const FETCHES_AT_ONCE = 4

/** What the API answers of a version to check: see `prepareArtifactCheck` in `@sixb/core`. */
type Prepared =
  | { readonly layout: null }
  | {
      readonly layout: PagesLayout
      readonly frame: string
      readonly themes: Readonly<Record<string, unknown>>
      readonly entry?: string
      readonly boards?: readonly unknown[]
      readonly overview?: unknown
    }
  | PreparedVideo

interface PreparedVideo {
  readonly layout: "video"
  readonly frame: string
  readonly durationMs: number
  readonly scenes: readonly {
    readonly id: string
    readonly startMs: number
    readonly durationMs: number
  }[]
  readonly files: readonly {
    readonly path: string
    readonly from?: string
    readonly missing?: string
  }[]
}

/**
 * Looks at a version, or returns undefined for one the app draws itself, such as a sheet or a
 * Markdown document: there is nothing to look at.
 */
export async function checkArtifact(
  api: ApiClient,
  input: {
    readonly id: string
    readonly version: number | "latest"
    /** The version's videos and sounds that are on this computer, by path. */
    readonly recordings?: ReadonlyMap<string, string>
  }
): Promise<ArtifactCheck | undefined> {
  const route = `/api/artifacts/${idSegment(input.id)}/versions/${input.version}`
  const answer = asRecord(await api.post(`${route}/check`, {}))
  const prepared = answer.check as Prepared
  const revision = Number(answer.revision)
  if (prepared.layout === null) return undefined
  if (prepared.layout === "video" && !(await onPath("hyperframes"))) {
    return skipped("HyperFrames is not installed here")
  }

  const { recordings = new Map() } = input
  const progress = statusLine()
  const frame = await serveFrame(api, {
    frame: prepared.frame,
    query: (name) => api.get(`${route}/queries/${name}`),
    recordings,
  })
  const work = await mkdtemp(join(tmpdir(), "sixb-check-"))
  const clear = onInterrupt(() => rmSync(work, { recursive: true, force: true }))
  try {
    progress.show("Checking…")
    const pictures = await picturesFolder(`${input.id}-r${revision}`)
    const seen =
      prepared.layout === "video"
        ? await lookAtVideo(api, prepared, { work, pictures, url: frame.url, recordings })
        : await lookAtPages(prepared, { work, pictures, url: frame.url })
    if ("reason" in seen) return seen

    return {
      status: "checked",
      revision,
      pictures,
      look: seen.look,
      warnings: [...queryWarnings(frame.failedQueries), ...seen.warnings],
    }
  } finally {
    progress.clear()
    frame.close()
    clear()
    await rm(work, { recursive: true, force: true })
  }
}

interface Look {
  readonly look: string
  readonly warnings: readonly CheckWarning[]
}
type Skipped = Extract<ArtifactCheck, { readonly status: "skipped" }>

/** Where a check works, where its pictures go, and where the version's frame is. */
interface CheckPlace {
  readonly work: string
  readonly pictures: string
  readonly url: string
}

async function lookAtPages(
  prepared: Exclude<Prepared, PreparedVideo | { readonly layout: null }>,
  { work, pictures, url }: CheckPlace
): Promise<Look | Skipped> {
  const { layout, themes, entry, boards, overview } = prepared
  const report = await runScript<PagesReport>(work, pagesScript, PAGES_DEADLINE_MS, {
    layout,
    url,
    themes,
    entry,
    boards,
    overview,
    out: pictures,
    probe: `(${layoutProbe.toString()})`,
  })
  if ("reason" in report) return report

  return { look: pagesLook(layout, report), warnings: pagesWarnings(layout, report) }
}

async function lookAtVideo(
  api: ApiClient,
  video: PreparedVideo,
  {
    work,
    pictures,
    url,
    recordings,
  }: CheckPlace & { readonly recordings: ReadonlyMap<string, string> }
): Promise<Look | Skipped> {
  const project = join(work, "project")
  const missing = await layOutProject(api, video, project, recordings)

  const frames = videoInstants(video)
  const report = await runScript<VideoReport>(work, videoScript, VIDEO_DEADLINE_MS, {
    url,
    project,
    instants: frames.map((frame) => playingAt(video, frame.atMs)),
    looks: mediaInstants(video, frames).map((atMs) => playingAt(video, atMs)),
    out: pictures,
    probe: `(${mediaProbe.toString()})`,
  })
  if ("reason" in report) return report

  return {
    look: videoLook(frames, report, (path) => relative(pictures, path)),
    warnings: videoCheckWarnings(video, report, missing),
  }
}

/**
 * What a video's HTML is served with for the frame alone: its player, where HyperFrames brings its
 * own, and the proxy a recording is asked for by, where the project holds one file at its path.
 */
const FRAME_ONLY =
  /<script src="[^"]*__sixb\/(?:video|hyperframes)\.js"><\/script>|\?sixb-proxy=[\w-]*/g

/**
 * Lays a video out as the project its export renders: its HTML as the frame serves it, a recording
 * it plays from here or as its proxy, and every other file. Returns those left out, with why.
 */
async function layOutProject(
  api: ApiClient,
  { frame, files }: PreparedVideo,
  project: string,
  recordings: ReadonlyMap<string, string>
): Promise<{ readonly path: string; readonly why: string }[]> {
  const missing: { path: string; why: string }[] = []
  const signal = AbortSignal.timeout(FETCH_MS)

  const layOut = async ({ path, from, missing: why }: PreparedVideo["files"][number]) => {
    const target = join(project, path)
    if (relative(project, target).startsWith("..")) return
    await mkdir(dirname(target), { recursive: true })

    const here = recordings.get(path)
    if (here) return await symlink(here, target)
    if (from === undefined) {
      missing.push({ path, why: why ?? "it is not served" })
      return
    }

    try {
      if (!/\.html?$/i.test(path))
        return await api.download(`${frame}${from}`, target, undefined, signal)
      const text = await (await api.open(`${frame}${from}`, { signal })).text()
      await writeFile(target, text.replace(FRAME_ONLY, ""))
    } catch (error) {
      const late = signal.aborted ? "it took too long to download" : undefined
      missing.push({ path, why: late ?? (error instanceof Error ? error.message : String(error)) })
    }
  }

  const waiting = [...files]
  await Promise.all(
    Array.from({ length: Math.min(FETCHES_AT_ONCE, files.length) }, async () => {
      for (let file = waiting.shift(); file; file = waiting.shift()) await layOut(file)
    })
  )
  return missing
}

/** Runs one of the check's scripts on its job, and returns the line of JSON it reports. */
async function runScript<Report>(
  work: string,
  script: string,
  deadlineMs: number,
  job: Readonly<Record<string, unknown>>
): Promise<Report | Skipped> {
  await writeFile(join(work, "browser.cjs"), browserScript)
  await writeFile(join(work, "check.cjs"), script)
  await writeFile(join(work, "job.json"), JSON.stringify({ ...job, deadlineMs }))

  const { stdout, stderr, missing, timedOut } = await runNode(
    [join(work, "check.cjs"), join(work, "job.json")],
    deadlineMs + GRACE_MS
  )
  if (missing) return skipped("Node.js is not installed here")

  // A report counts however the script ended: one that hung on its way out still found it.
  const report = lastJson(stdout)
  if (report?.skipped) {
    return skipped(
      "there is no browser here: install Playwright in the folder you run this from, or set SIXB_PLAYWRIGHT to where it is"
    )
  }
  if (report && typeof report.failed !== "string") return report as Report
  if (timedOut) return skipped(`it took longer than ${deadlineMs / 1000} seconds`)
  const reason = String(report?.failed ?? stderr.trim())
  return skipped(`it failed: ${reason.replace(/\s+/g, " ").slice(0, 300) || "it gave no reason"}`)
}

function runNode(
  args: readonly string[],
  timeoutMs: number
): Promise<{
  readonly stdout: string
  readonly stderr: string
  readonly missing: boolean
  readonly timedOut: boolean
}> {
  return new Promise((resolve) => {
    const child = spawn("node", args, { stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    let timedOut = false
    child.stdout.on("data", (chunk) => {
      stdout += chunk
    })
    child.stderr.on("data", (chunk) => {
      stderr += chunk
    })

    let killing: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGTERM")
      killing = setTimeout(() => child.kill("SIGKILL"), STOP_MS)
    }, timeoutMs)
    const clear = onInterrupt(() => child.kill("SIGTERM"))
    const end = (missing: boolean) => {
      clearTimeout(timer)
      clearTimeout(killing)
      clear()
      resolve({ stdout, stderr, missing, timedOut })
    }
    child.on("error", () => end(true))
    child.on("close", () => end(false))
  })
}

function lastJson(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text.trim().split("\n").at(-1) ?? ""))
  } catch {
    return undefined
  }
}

/**
 * An empty folder for a revision's pictures: in an Agent's run, among its files, where a child it
 * hands them to finds them; elsewhere, a temporary one.
 */
async function picturesFolder(name: string): Promise<string> {
  const run = process.env.SIXB_CONTEXT_DIR
  if (!run) return mkdtemp(join(tmpdir(), `sixb-${name}-`))

  const folder = join(run, "checks", name)
  await rm(folder, { recursive: true, force: true })
  await mkdir(folder, { recursive: true })
  return folder
}

/** A document no object holds yet shows its written text: its holder is no query that failed. */
const HOLDER_QUERY = "holder"

function queryWarnings(failed: ReadonlyMap<string, string>): CheckWarning[] {
  return [...failed]
    .filter(([name]) => name !== HOLDER_QUERY)
    .map(([name, reason]) => ({
      code: "query_failed",
      message: `Query '${name}' failed when the check ran it as you: ${reason.replace(/^\[Sixb\] /, "").replace(/([^.!?])$/, "$1.")} It was checked with sixb.query("${name}") rejecting, as it does for every reader it fails for.`,
    }))
}

async function onPath(command: string): Promise<boolean> {
  for (const folder of (process.env.PATH ?? "").split(delimiter)) {
    const found = await access(join(folder, command)).then(
      () => true,
      () => false
    )
    if (folder && found) return true
  }
  return false
}

function skipped(reason: string): Skipped {
  return { status: "skipped", reason }
}

/** Why a check could not start, in a word for whoever published: it never fails a publish. */
export function checkFailure(error: unknown): ArtifactCheck {
  const unknown = error instanceof CliError && error.body.status === 404
  return skipped(
    unknown
      ? "this Sixb instance is older than this command, and does not check versions"
      : `it failed: ${error instanceof Error ? error.message : String(error)}`
  )
}
