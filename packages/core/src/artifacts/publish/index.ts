/**
 * Publishing for this repo's packages: an Agent's run publishes through the same checks as anyone,
 * a version is prepared for `sixb artifacts check`, and the pictures of a canvas's boards, and what
 * is derived of a version's media, are kept beside what is published.
 */

export { BOARD_PREVIEW_JOB } from "../canvas-display"
export { type ArtifactCheck, prepareArtifactCheck } from "../check/check"
export { ARTIFACT_LIMITS, artifactSizeLimits } from "../limits"
export { artifactHasLink } from "../links"
export {
  MAX_MEDIA_DURATION_MS,
  MEDIA_JOB,
  MEDIA_PARTS,
  type MediaJobBudget,
  mapMediaParts,
  mediaJobBudget,
  unmadeMediaParts,
} from "../media/media"
export { artifactQueryName } from "../queries"
export { readArtifactVersion } from "../version-ref"
export { VIDEO_ENTRY } from "../video/composition"
export {
  VIDEO_ENGINE,
  VIDEO_EXPORT_JOB,
  VIDEO_SEGMENT_JOB,
  VIDEO_SEGMENT_SETTINGS,
  type VideoExportPlan,
  type VideoMediaFile,
  type VideoSegment,
  videoExportKeys,
  videoExportPlan,
  videoExportStatus,
  videoSegmentTimeoutMs,
} from "../video/export"
export {
  playTogether,
  videoFrameCount,
  videoSegmentIndex,
  videoSegmentRender,
} from "../video/project"
export {
  missingVideoStills,
  VIDEO_STILL_WIDTH,
  VIDEO_STILLS_JOB,
  type VideoStill,
  videoPoster,
  videoSceneStills,
  videoStills,
} from "../video/stills"
export { checkArtifactFiles, titleFileName } from "./files"
export {
  DOCUMENT_PDF_JOB,
  documentPdfKey,
  MAX_DOCUMENT_PDF_BYTES,
} from "./pdf"
export {
  BOARD_PREVIEW_MEDIA_TYPES,
  type BoardPreviewInput,
  type BoardPreviewStatus,
  boardPreview,
  boardPreviewStatuses,
  boardPreviews,
  boardsReadLiveData,
  MAX_BOARD_PREVIEW_BYTES,
  type MissingBoardPreview,
  missingBoardPreviews,
  type RefusedBoardPreview,
  storeBoardPreviews,
} from "./previews"
export {
  type ArtifactQueryAnswers,
  parseArtifactQueryAnswers,
} from "./query-answers"
export { readVideoVersion, type VideoVersionRead } from "./validate/video"
export { videoSceneFiles, videoSoundProject } from "./video"
