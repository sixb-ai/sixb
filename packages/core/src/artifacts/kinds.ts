/** The kinds of artifact Sixb renders. An artifact's kind is fixed when it is created. */
export const ARTIFACT_KINDS = [
  "document",
  "sheet",
  "slides",
  "page",
  "canvas",
  "video",
  "file",
] as const

export type ArtifactKind = (typeof ARTIFACT_KINDS)[number]

export function isArtifactKind(value: unknown): value is ArtifactKind {
  return typeof value === "string" && (ARTIFACT_KINDS as readonly string[]).includes(value)
}

/**
 * Whether an artifact is edited live, and so keeps its content as a document: a canvas, a
 * document, Markdown or designed, which people edit in place, and a video, cut on its timeline.
 */
export function keepsDocument(kind: ArtifactKind): boolean {
  return kind === "canvas" || kind === "document" || kind === "video"
}
