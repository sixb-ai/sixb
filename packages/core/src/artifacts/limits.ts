import { MAX_FILE_UPLOAD_BYTES } from "../blob-storage/constants"
import type { ArtifactKind } from "./kinds"

/** How many bytes one file, and all of a version's files together, may hold. */
export interface ArtifactSizeLimits {
  readonly maxFileBytes: number
  /** Every file the version lists, counted at full size, even one an earlier version holds. */
  readonly maxVersionBytes: number
}

/** What one version may hold. Publishing refuses a version over any of these. */
export const ARTIFACT_LIMITS = {
  maxFiles: 500,
  /** Any kind's sizes, unless `sizesByKind` gives its own: read them with `artifactSizeLimits`. */
  maxFileBytes: 25 * 1024 * 1024,
  maxVersionBytes: 250 * 1024 * 1024,
  /**
   * The kinds whose files may be larger. A file artifact's one file may be a long recording, as
   * large as one upload may be: it is uploaded staged and served by range, never read whole.
   */
  sizesByKind: {
    file: { maxFileBytes: MAX_FILE_UPLOAD_BYTES, maxVersionBytes: MAX_FILE_UPLOAD_BYTES },
    /**
     * A video's footage is as large as one upload, and its version holds every original it plays:
     * an export downloads them all to its sandbox's disk, beside the frames it renders.
     */
    video: { maxFileBytes: MAX_FILE_UPLOAD_BYTES, maxVersionBytes: 8 * 1024 * 1024 * 1024 },
  } satisfies Partial<Record<ArtifactKind, ArtifactSizeLimits>>,
  maxPathLength: 512,
  maxTitleLength: 200,
  /** A document's Markdown is parsed whole when it is published. */
  maxDocumentBytes: 2 * 1024 * 1024,
  maxThemeBytes: 4 * 1024,
  maxWorkbookBytes: 256 * 1024,
  /** A sheet's limits keep the grid quick and its charts readable. */
  maxSheets: 20,
  maxSheetRows: 100_000,
  /** The viewer reads a sheet whole, and reads at most this much. */
  maxSheetFileBytes: 5 * 1024 * 1024,
  maxSheetColumns: 200,
  maxCharts: 10,
  maxChartSeries: 5,
  /** One slice per theme chart color, so no two slices share one. */
  maxPieSlices: 5,
  /** A deck's `index.html` is parsed whole when it is published. */
  maxDeckBytes: 2 * 1024 * 1024,
  /** A page's `index.html` is parsed whole when it is published; its scripts and data are not. */
  maxPageBytes: 2 * 1024 * 1024,
  maxSlides: 100,
  /** A canvas's items, its live boards, and where they may sit, in pixels. */
  maxCanvasBytes: 512 * 1024,
  maxCanvasItems: 1000,
  maxCanvasBoards: 100,
  minCanvasItemSize: 40,
  maxCanvasItemSize: 8000,
  maxCanvasPosition: 100_000,
  /** A note's or a text's words, in characters. */
  maxCanvasTextLength: 2000,
  /** An item's title, a shape's words, or an arrow's label, in characters. */
  maxCanvasLabelLength: 120,
  /** A board's HTML is parsed whole when it is published, as a page's is. */
  maxBoardBytes: 2 * 1024 * 1024,
  /** A video's scenes, and how long it plays, in all. */
  maxVideoScenes: 200,
  maxVideoSeconds: 600,
  /** A video frame's width or height, in pixels: 4K. */
  maxVideoSize: 3840,
  /** The video and sound files a video plays, each probed and proxied once it is published. */
  maxVideoMediaFiles: 50,
  /** A video's `index.html` and each scene's HTML are parsed whole when it is published. */
  maxSceneBytes: 1024 * 1024,
  /** `artifact:` addresses one version may use. */
  maxReferences: 200,
  /** `queries/<name>.json` files, each run for every reader who opens the version. */
  maxQueries: 20,
  maxQueryBytes: 64 * 1024,
  /** What one query returns at most; past it, its result says it is truncated. */
  maxQueryRows: 10_000,
} as const

/** What one file, and one version, of an artifact of `kind` may hold. */
export function artifactSizeLimits(kind: ArtifactKind): ArtifactSizeLimits {
  const sizes: Partial<Record<ArtifactKind, ArtifactSizeLimits>> = ARTIFACT_LIMITS.sizesByKind
  return (
    sizes[kind] ?? {
      maxFileBytes: ARTIFACT_LIMITS.maxFileBytes,
      maxVersionBytes: ARTIFACT_LIMITS.maxVersionBytes,
    }
  )
}

/**
 * What a page may keep for each reader with `sixb.state`, across its versions: values are JSON,
 * counted by their UTF-8 bytes as written.
 */
export const ARTIFACT_STATE_LIMITS = {
  maxKeyLength: 128,
  maxValueBytes: 64 * 1024,
  maxKeys: 100,
  maxBytes: 1024 * 1024,
} as const

/**
 * The restore points each artifact keeps: one before each Agent turn's first write to it, one
 * before each restore, and one before a stretch of edits by anyone else. Taking one more forgets
 * the oldest.
 */
export const ARTIFACT_RESTORE_POINTS = 50

/** How long an artifact goes unwritten before the next edit starts another stretch of them. */
export const ARTIFACT_EDITS_PAUSE_MS = 30 * 60 * 1000

/** How long a stretch of edits lasts at most: past it, the next edit starts another. */
export const ARTIFACT_EDITS_STRETCH_MS = 60 * 60 * 1000

/** How many of the objects that hold an artifact one read lists. */
export const ARTIFACT_HOLDERS_LIMIT = 20

/** How many users and groups, the project counting as one, an artifact is shared with directly. */
export const ARTIFACT_SHARING_LIMIT = 100

/** What an artifact's comments may hold. */
export const ARTIFACT_COMMENT_LIMITS = {
  /** Comments and replies, together. */
  maxComments: 1_000,
  /**
   * Those of them shared links' guests wrote, together: a visitor opens as many sessions as they
   * like, so only a cap on all guests keeps room for the members.
   */
  maxGuestComments: 200,
  /** A comment's words, in characters. */
  maxBodyLength: 4_000,
  /** The words that name the element it is about. */
  maxLabelLength: 120,
} as const
