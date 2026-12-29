/**
 * Frames for this repo's packages: the server issues and serves them, with the kit and runtime, to
 * the app and to a check of a version.
 */

// A frozen designed document as its frame shows it: the values written in, none read again.
export { frozenDocumentHtml } from "../document-fill"
// A video's frame plays each recording's proxy once it is ready, under a name of its own.
export { MEDIA_PROXY_PARAM, requestedMediaProxy } from "../media/media"
// What a frame's `sixb.query` reads: the route serves it, and the layout check serves it too.
export {
  type SerializedArtifactQueryResult,
  serializeArtifactQueryResult,
} from "../serialize-query"
export {
  FRAME_ASSETS,
  FRAME_CDN_ALLOWLIST,
  FRAME_CDN_TARGETS,
  FRAME_REFERENCE_PATH,
  FRAME_REFERENCE_PREFIX,
  injectFrameAssets,
  markDocumentSections,
  rewriteFrameReferences,
  rewriteVideoProxies,
} from "./assets"
export { frameEntries, frameLayout } from "./entries"
export { ARTIFACT_FRAME_ROUTE_PREFIX, createArtifactFrame, resolveArtifactFrame } from "./grants"
export { HYPERFRAMES_VERSION } from "./hyperframes"
export { type FrameTheme, frameThemes } from "./kit"
export { frameLender, videoFrameFiles } from "./video-files"
