import type { CheckWarning } from "./layout"
import type { MediaHidden, MediaSight } from "./media-probe"

// What a video's check pictures and looks at, and what it saw as warnings whoever wrote the video
// can act on. HyperFrames checks the files its export renders; the probe looks at the media.

/** The most frames a check pictures, whatever the video's length: its contact sheet stays legible. */
const MAX_FRAMES = 24
/**
 * How far into a scene its start is sampled: past the first frames of what it brings in, so a frame
 * shows that rather than the instant before it arrives.
 */
const ARRIVED_MS = 400
/** The most a check reports of HyperFrames' findings; the contact sheet shows the rest. */
const MAX_WARNINGS = 12
/**
 * How often the check looks at the media between its frames, and the most looks it takes: a box left
 * empty for two seconds is seen empty twice, in a long video for a little longer. A look is a seek
 * and a few computed styles, a fraction of a frame.
 */
const LOOK_EVERY_MS = 1_000
const MAX_LOOKS = 240
/** The frames on each contact sheet, as `hyperframes snapshot` pages them, numbered from 1. */
const SHEET_FRAMES = 9
/**
 * What HyperFrames reports that a Sixb video is built to do: scenes that follow one another each
 * leave the root's timeline before it ends.
 */
const EXPECTED = new Set(["subcomposition_blanks_before_host"])
/**
 * The passes of `hyperframes check` that judge style rather than what breaks: WCAG contrast, and
 * craft (type under a size, lines on screen too briefly, a first frame or a stretch with nothing
 * new, a film with no sound). Those choices are the person's and the project's;
 * hyperframes.cjs skips both, and a release that reports them anyway is not heard.
 */
const STYLE_PASSES = new Set(["contrast", "craft"])

/** A video's scenes, as a check reads them. */
export interface VideoOutline {
  readonly durationMs: number
  readonly scenes: readonly {
    readonly id: string
    readonly startMs: number
    readonly durationMs: number
  }[]
}

/** An instant a check pictures, and the scene on screen then. */
export interface VideoFrame {
  readonly atMs: number
  readonly scene: string
}

/** What `hyperframes.cjs` reports. */
export interface VideoReport {
  readonly findings?: readonly VideoFinding[]
  readonly sheets?: readonly string[]
  readonly frames?: readonly { readonly path: string; readonly time: number }[]
  /** What each scene playing at each instant shows of its media, as `mediaProbe` sees it. */
  readonly media?: readonly MediaSample[]
  readonly stopped?: string
}

/** One finding of `hyperframes check`, as its JSON writes it. */
interface VideoFinding {
  /** The pass of `hyperframes check` that found it, as hyperframes.cjs names it. */
  readonly pass?: string
  readonly code: string
  readonly severity: "error" | "warning" | "info"
  readonly message: string
  readonly fixHint?: string
  readonly text?: string
  /** Seconds into the video where it is first seen. */
  readonly time?: number
  readonly sourceFile?: string
  readonly file?: string
  /** What a request that failed asked for. */
  readonly url?: string
}

/** What the probe saw at an instant of the check, in seconds. */
export interface MediaSample {
  readonly time: number
  readonly sights: readonly MediaSight[]
}

/** An instant, in seconds as the browser seeks to it, with the scenes playing then. */
export function playingAt(outline: VideoOutline, atMs: number) {
  return { at: atMs / 1000, scenes: scenesAt(outline, atMs).map((scene) => scene.id) }
}

/**
 * Where a video's contact sheets are, and which scene each of their frames shows: `1–3 intro,
 * 4–6 demo`, as each sheet numbers its own frames from 1.
 */
export function videoLook(
  frames: readonly VideoFrame[],
  report: VideoReport,
  nameOf: (path: string) => string
): string {
  const { sheets = [] } = report
  const taken = new Set((report.frames ?? []).map((frame) => Math.round(frame.time * 1000)))
  const scenes = frames.filter((frame) => taken.has(frame.atMs)).map((frame) => frame.scene)
  if (sheets.length === 0) {
    return "The check took no frames. Look at the video yourself: run hyperframes snapshot on its folder, and open the contact sheet."
  }

  const legends = sheets.map((sheet, page) => {
    const shown = scenes.slice(page * SHEET_FRAMES, (page + 1) * SHEET_FRAMES)
    const runs: { scene: string; first: number; last: number }[] = []
    shown.forEach((scene, index) => {
      const run = runs.at(-1)
      if (run?.scene === scene) run.last = index + 1
      else runs.push({ scene, first: index + 1, last: index + 1 })
    })

    const legend = runs
      .map(({ scene, first, last }) => `${first === last ? first : `${first}–${last}`} ${scene}`)
      .join(", ")
    return `${nameOf(sheet)} (${legend})`
  })
  return `${legends.join("; ")}: ${scenes.length} frames, numbered by scene on each contact sheet, each also a PNG at full size beside it. Open each contact sheet and look at every frame as a viewer would, fix what the warnings name and what you see, and publish it again.`
}

/** What the check saw, first the media no viewer sees, then what HyperFrames found. */
export function videoCheckWarnings(
  outline: VideoOutline,
  report: VideoReport,
  missing: readonly { readonly path: string; readonly why: string }[]
): CheckWarning[] {
  return [
    ...hiddenMediaWarnings(outline, report.media ?? []),
    ...videoWarnings(report.findings ?? [], outline),
    ...missing.map(({ path, why }) => ({
      code: "video_unchecked_media",
      message: `${path} was not checked, and its frames show without it: ${why.slice(0, 200).replace(/\.$/, "")}.`,
    })),
    ...(report.stopped === undefined
      ? []
      : [
          {
            code: "video_check_incomplete",
            message: `The check stopped early: ${report.stopped.slice(0, 200)}. Run hyperframes check and snapshot on the video's folder, with more time.`,
          },
        ]),
  ]
}

/**
 * The instants a check snapshots: the first frame, the thumbnail, then each scene's start, once
 * what comes in has come in, its middle, and its end, before it cuts away. Past `MAX_FRAMES`, each
 * scene's middle, and past that, frames spread evenly over the video, so a long one takes as long
 * to check as a short one.
 *
 * A scene's start is sampled `ARRIVED_MS` in, whatever its length: sooner, a caption that fades in
 * is caught half seen. Only a scene too short for it is sampled a third of the way in, before its
 * middle.
 */
export function videoInstants(outline: VideoOutline): VideoFrame[] {
  const first = { atMs: 0, scene: sceneAt(outline, 0) }
  return [first, ...sceneInstants(outline, MAX_FRAMES - 1)]
}

function sceneInstants(outline: VideoOutline, most: number): VideoFrame[] {
  const { scenes, durationMs } = outline
  const last = Math.max(0, durationMs - 1)

  const each = (atMs: number) => {
    const at = Math.min(last, Math.max(0, Math.round(atMs)))
    return { atMs: at, scene: sceneAt(outline, at) }
  }

  if (scenes.length * 3 <= most) {
    return scenes.flatMap((scene) => {
      const end = scene.startMs + scene.durationMs
      return [
        scene.startMs + Math.min(ARRIVED_MS, scene.durationMs / 3),
        scene.startMs + scene.durationMs / 2,
        end - Math.min(250, scene.durationMs * 0.1),
      ].map((atMs) => ({ atMs: Math.round(atMs), scene: scene.id }))
    })
  }
  if (scenes.length <= most) {
    return scenes.map((scene) => ({
      atMs: Math.round(scene.startMs + scene.durationMs / 2),
      scene: scene.id,
    }))
  }
  return Array.from({ length: most }, (_, index) => each(((index + 0.5) * durationMs) / most))
}

/**
 * The instants the check looks at the media: each it snapshots, and one every `LOOK_EVERY_MS`
 * between, spread wider past `MAX_LOOKS`.
 */
export function mediaInstants(outline: VideoOutline, frames: readonly VideoFrame[]): number[] {
  const every = Math.max(LOOK_EVERY_MS, outline.durationMs / MAX_LOOKS)
  const looks = new Set(frames.map((frame) => frame.atMs))
  for (let atMs = every; atMs < outline.durationMs; atMs += every) looks.add(Math.round(atMs))
  return [...looks].sort((a, b) => a - b)
}

/** How a warning says why a video or an image cannot be seen. */
const HIDDEN: Record<MediaHidden, string> = {
  display: "it or a parent is display: none",
  visibility: "it is visibility: hidden",
  opacity: "its opacity, or a parent's, is 0",
  size: "it has no size",
  outside: "it lies outside the frame",
}

/**
 * What the media the check looked at leave unseen, each named by its scene, its file and when:
 *
 * - a box that frames footage, such as a phone or a card, on screen empty at two looks in a row,
 *   a second or more apart: nothing it frames plays, or shows. Its clip ended before the box left,
 *   or the tween that was to bring the footage in never ran.
 * - a video or an image never seen while it plays: hidden at every instant the check looked at it
 *   then. A viewer sees what is behind it instead, such as a black phone where the footage should
 *   be. One already named by its empty box is not named again.
 */
export function hiddenMediaWarnings(
  outline: VideoOutline,
  samples: readonly MediaSample[]
): CheckWarning[] {
  const scenes = new Map(outline.scenes.map((scene) => [scene.id, scene]))
  // Each element, by its scene and place, with what it showed at each instant it plays.
  const media = new Map<
    string,
    { sight: MediaSight; seen: { atMs: number; hidden?: MediaHidden }[] }
  >()
  // Each box, by its scene and place, with what it framed at each instant it was looked at: why
  // it was empty, if it showed and nothing in it did.
  const boxes = new Map<
    string,
    { sights: MediaSight[]; looks: { atMs: number; empty?: Empty }[] }
  >()

  for (const sample of [...samples].sort((a, b) => a.time - b.time)) {
    const atMs = Math.round(sample.time * 1000)
    // The boxes looked at in this instant: whether each shows, and why each medium in it does not.
    const framed = new Map<
      string,
      { away: boolean; sights: MediaSight[]; unseen: (Empty | undefined)[] }
    >()

    for (const sight of sample.sights) {
      const scene = scenes.get(sight.scene)
      if (!scene) continue

      // When it plays, within its scene: an instant outside it does not judge it.
      const from = scene.startMs + sight.start * 1000
      const sceneEnd = scene.startMs + scene.durationMs
      const to = Math.min(
        sight.duration === undefined ? sceneEnd : from + sight.duration * 1000,
        sceneEnd
      )
      const playing = atMs >= from && atMs < to

      const key = `${sight.scene}\0${sight.index}\0${sight.file}`
      if (playing) {
        const each = media.get(key) ?? { sight, seen: [] }
        each.seen.push({ atMs, ...(sight.hidden ? { hidden: sight.hidden } : {}) })
        media.set(key, each)
      }

      if (!sight.box || atMs < scene.startMs || atMs >= sceneEnd) continue
      const boxKey = `${sight.scene}\0${sight.box.index}`
      const box = framed.get(boxKey) ?? { away: false, sights: [], unseen: [] }
      box.away ||= sight.box.hidden !== undefined
      box.sights.push(sight)
      box.unseen.push(
        atMs < from
          ? { why: `it starts playing at ${seconds(from)}`, timed: true }
          : atMs >= to
            ? { why: `it stopped playing at ${seconds(to)}`, timed: true }
            : sight.hidden
              ? { why: HIDDEN[sight.hidden], timed: false }
              : undefined
      )
      framed.set(boxKey, box)
    }

    for (const [key, box] of framed) {
      const each = boxes.get(key) ?? { sights: box.sights, looks: [] }
      const [empty] = box.unseen
      const shows = box.away || box.unseen.some((why) => why === undefined)
      each.looks.push({ atMs, ...(!shows && empty ? { empty } : {}) })
      boxes.set(key, each)
    }
  }

  const warnings: CheckWarning[] = []
  const named = new Set<string>()

  for (const { sights, looks } of boxes.values()) {
    const run = emptyRun(looks)
    const [first] = sights
    const empty = run?.[0]?.empty
    if (!run || !first || !empty) continue

    for (const sight of sights) named.add(`${sight.scene}\0${sight.index}\0${sight.file}`)
    const fix = empty.timed
      ? "Play it for as long as its box shows, by its data-start and data-duration"
      : "Make sure what brings it in runs while its box shows and targets it"
    warnings.push({
      code: "video_media_box_empty",
      part: first.scene,
      message: `${span(run.map((look) => look.atMs))}, in scene '${first.scene}': the box that frames the <${first.tag}> ${first.file} is on screen with nothing in it: ${empty.why}. Viewers see an empty frame. ${fix}, or take the box out with it.`,
    })
  }

  for (const [key, { sight, seen }] of media) {
    if (named.has(key) || seen.length === 0 || seen.some((at) => at.hidden === undefined)) continue

    const why = [...new Set(seen.map((at) => HIDDEN[at.hidden ?? "opacity"]))].join(", then ")
    warnings.push({
      code: "video_media_hidden",
      part: sight.scene,
      message: `${span(seen.map((at) => at.atMs))}, in scene '${sight.scene}': the <${sight.tag}> ${sight.file} never shows while it plays: ${why}. Viewers see what is behind it instead. Make sure what brings it in runs within the scene and targets it, or remove it if it is not meant to show.`,
    })
  }
  return warnings.slice(0, MAX_WARNINGS)
}

/** Why a box shows empty: what its first medium says, and whether that is its clip's times. */
interface Empty {
  readonly why: string
  readonly timed: boolean
}

/** The first looks in a row at a box that each found it empty, when there are two or more. */
function emptyRun<Look extends { readonly empty?: Empty }>(
  looks: readonly Look[]
): Look[] | undefined {
  let run: Look[] = []
  for (const look of looks) {
    if (look.empty === undefined) {
      if (run.length >= 2) return run
      run = []
    } else run.push(look)
  }
  return run.length >= 2 ? run : undefined
}

/** The scene on screen at an instant: of those that overlap there, the last to start. */
function sceneAt(outline: VideoOutline, atMs: number): string {
  return (scenesAt(outline, atMs).at(-1) ?? outline.scenes.at(-1))?.id ?? ""
}

/** The scenes playing at an instant: two in a crossfade. */
function scenesAt(outline: VideoOutline, atMs: number): VideoOutline["scenes"][number][] {
  return outline.scenes.filter(
    (scene) => scene.startMs <= atMs && atMs < scene.startMs + scene.durationMs
  )
}

/**
 * HyperFrames' findings as warnings, errors first, then by when they are seen: each says when,
 * in which scene, or in which file, what is wrong and how HyperFrames would fix it.
 */
export function videoWarnings(
  findings: readonly VideoFinding[],
  outline: VideoOutline
): CheckWarning[] {
  // A computer without the CDNs fails every request to them, which the app and the export make.
  const offline = findings.filter(unreachable)
  const reported = findings
    .filter(
      (finding) =>
        !unreachable(finding) &&
        finding.severity !== "info" &&
        !EXPECTED.has(finding.code) &&
        !STYLE_PASSES.has(finding.pass ?? "")
    )
    .sort(
      (a, b) =>
        Number(b.severity === "error") - Number(a.severity === "error") ||
        (a.time ?? 0) - (b.time ?? 0)
    )

  const warnings: CheckWarning[] = reported.slice(0, MAX_WARNINGS).map((finding) => {
    const at = finding.time === undefined ? undefined : Math.round(finding.time * 1000)
    const scene = at === undefined ? undefined : sceneAt(outline, at)
    const file = finding.sourceFile ?? finding.file
    const where =
      at !== undefined && scene
        ? `At ${seconds(at)}, in scene '${scene}'`
        : file
          ? `In ${file.replace(/^.*\/project\//, "")}`
          : "In the video"
    const text = finding.text ? ` (“${oneLine(finding.text).slice(0, 60)}”)` : ""
    const fix = finding.fixHint ? ` ${oneLine(finding.fixHint).slice(0, 300)}` : ""

    return {
      code: `video_${finding.code}`,
      ...(scene ? { part: scene } : {}),
      message: `${where}: ${oneLine(finding.message)}${text}${fix}`,
    }
  })

  const more = reported.length - warnings.length
  if (more > 0) {
    warnings.push({
      code: "video_more",
      message: `${more} more finding${more === 1 ? "" : "s"}; run hyperframes check on the video to see every one.`,
    })
  }

  // First: it explains the script errors that follow it.
  if (offline.length > 0) {
    const hosts = [...new Set(offline.map((finding) => new URL(finding.url ?? "").hostname))]
    const files = offline.length === 1 ? "the file" : `the ${offline.length} files`
    warnings.unshift({
      code: "video_cdn_unreachable",
      message: `This computer cannot reach ${hosts.join(", ")}, so the check ran without ${files} the video loads from there: its frames show no motion a library drives and fallback fonts, and a script error that follows is this computer's. The app and the export load them: keep them as they are.`,
    })
  }
  return warnings
}

/** A request to a CDN, all a video may load from the web, that failed for want of a network. */
function unreachable(finding: VideoFinding): boolean {
  const { code, url, message } = finding
  return (
    code === "request_failed" &&
    url !== undefined &&
    url.startsWith("https://") &&
    /net::ERR_(INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|CONNECTION_|ADDRESS_UNREACHABLE|NETWORK_|TIMED_OUT|PROXY_|TUNNEL_)/.test(
      message
    )
  )
}

/** `3.3 s`, as HyperFrames labels its frames. */
function seconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(2))} s`
}

/** `At 2 s`, or `From 0.4 s to 3.75 s` over instants in order. */
function span(atMs: readonly number[]): string {
  const first = atMs[0] ?? 0
  const last = atMs.at(-1) ?? first
  return first === last ? `At ${seconds(first)}` : `From ${seconds(first)} to ${seconds(last)}`
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}
