import type {
  ArtifactFile,
  ArtifactMediaRecord,
  ArtifactStorage,
  ArtifactVersionRecord,
} from "../../storage/artifacts/types"
import { CANVAS_FILE, parseCanvas } from "../canvas"
import { type FrameLayout, frameLayout } from "../frames/entries"
import { type ArtifactFrame, createArtifactFrame } from "../frames/grants"
import { FRAME_DEFAULT_THEMES, type FrameTheme, frameThemes } from "../frames/kit"
import { videoFrameFiles } from "../frames/video-files"
import { ARTIFACT_LIMITS } from "../limits"
import { isMediaFile, mediaProxyReference } from "../media/media"
import type { VideoOutline } from "../outline"
import { type ArtifactBlobStorage, readArtifactText } from "../publish/files"
import { readArtifactTheme } from "../publish/publish"
import type { ArtifactThemeMode } from "../theme"
import { canvasOverviewHtml, OVERVIEW_VIEWPORT } from "./overview"

// What `sixb artifacts check` opens to see a version as its reader does: the version's own frame,
// which its browser loads as the app does, and what the app would tell that frame. The CLI judges
// what it sees; nothing is kept but the frame's grant.

/** What a check opens, by how the version is laid out; none for a kind the app draws itself. */
export type ArtifactCheck =
  | { readonly layout: null }
  | (CheckedFrame & { readonly layout: Exclude<FrameLayout, "video">; readonly entry: string })
  | (CheckedFrame & {
      readonly layout: "canvas"
      readonly boards: readonly CheckedBoard[]
      /** The whole canvas as it opens, each board its picture at `boards/<id>.png`. */
      readonly overview?: { readonly html: string; readonly width: number; readonly height: number }
    })
  | {
      readonly layout: "video"
      readonly frame: ArtifactFrame
      readonly durationMs: number
      readonly scenes: readonly Pick<
        VideoOutline["scenes"][number],
        "id" | "startMs" | "durationMs"
      >[]
      readonly files: readonly CheckedVideoFile[]
    }

interface CheckedFrame {
  readonly frame: ArtifactFrame
  /** The themes its reader sees it in, first the one it is pictured in. */
  readonly themes: Readonly<Partial<Record<ArtifactThemeMode, FrameTheme>>>
}

/** A canvas's board: its page, and the size it is drawn at. */
export interface CheckedBoard {
  readonly id: string
  readonly file: string
  readonly w: number
  readonly h: number
}

/**
 * A file a video plays: at `from`, an address under its frame, a recording's proxy when it has one;
 * or left out, saying why.
 */
export type CheckedVideoFile =
  | { readonly path: string; readonly from: string }
  | { readonly path: string; readonly missing: string }

/** The most a sound weighs to be checked as it is, without a proxy: a podcast's length. */
const CHECKED_SOUND_BYTES = 64 * 1024 * 1024

/**
 * Prepares a version to be checked by whoever may read it: `read` reads the artifacts it shows as
 * they do.
 */
export async function prepareArtifactCheck(input: {
  readonly projectId: string
  readonly storage: ArtifactStorage
  readonly blobStorage: ArtifactBlobStorage
  readonly version: ArtifactVersionRecord
  readonly read: (
    artifactId: string,
    version: number | "latest"
  ) => Promise<ArtifactVersionRecord | null>
}): Promise<ArtifactCheck> {
  const { projectId, storage, blobStorage, version } = input
  const { outline } = version
  const layout = frameLayout(version)
  if (!layout) return { layout }

  const frame = await createArtifactFrame({ projectId, storage, version, read: input.read })
  if (outline.kind === "video") {
    const { files, media } = await videoFrameFiles(storage, projectId, {
      version,
      targets: frame.targets,
    })
    return {
      layout: "video",
      frame,
      durationMs: outline.durationMs,
      scenes: outline.scenes.map(({ id, startMs, durationMs }) => ({ id, startMs, durationMs })),
      files: files.map((file) => checkedVideoFile(file, media.get(file.file.digest))),
    }
  }

  const theme = await readArtifactTheme(blobStorage, version.files)
  const themes = frameThemes(theme)
  if (outline.kind !== "canvas") {
    return { layout: layout as Exclude<FrameLayout, "video">, frame, themes, entry: version.entry }
  }

  const boards = outline.items.flatMap((item) =>
    item.type === "board" ? [{ id: item.id, file: item.file, w: item.w, h: item.h }] : []
  )
  const overview = await canvasOverview(blobStorage, version, Object.values(themes)[0])
  return { layout: "canvas", frame, themes, boards, ...(overview ? { overview } : {}) }
}

/**
 * A canvas as it opens in light mode, the first a reader sees it in. What its boards lie on, its
 * notes and its arrows are the app's; the canvas's own theme is its boards' alone.
 */
async function canvasOverview(
  blobStorage: ArtifactBlobStorage,
  version: ArtifactVersionRecord,
  boardTheme: FrameTheme | undefined
) {
  const file = version.files.find((candidate) => candidate.path === CANVAS_FILE)
  if (!file) return undefined

  const parsed = parseCanvas(
    await readArtifactText(blobStorage, file, ARTIFACT_LIMITS.maxCanvasBytes)
  )
  if ("error" in parsed) return undefined

  const { tokens } = FRAME_DEFAULT_THEMES.light
  const html = canvasOverviewHtml({
    canvas: parsed.canvas,
    tokens,
    boardTokens: boardTheme?.tokens ?? tokens,
    image: (id) => `boards/${id}.png`,
  })
  return { html, ...OVERVIEW_VIEWPORT }
}

/** Where a check fetches a file a video plays: a recording is its proxy, or a sound as it is. */
function checkedVideoFile(
  entry: ArtifactFile,
  media: ArtifactMediaRecord | undefined
): CheckedVideoFile {
  const { path, file } = entry
  const from = path.split("/").map(encodeURIComponent).join("/")
  if (!isMediaFile(entry)) return { path, from }

  const proxy = mediaProxyReference(entry, media)
  if (proxy) return { path, from: `${from}${proxy.slice(proxy.indexOf("?"))}` }
  if (file.mediaType?.startsWith("audio/") && file.sizeBytes <= CHECKED_SOUND_BYTES) {
    return { path, from }
  }

  const made = media?.parts.proxy
  return {
    path,
    missing:
      made && "reason" in made
        ? `it has no proxy: ${made.reason}`
        : "its proxy is still being made",
  }
}
