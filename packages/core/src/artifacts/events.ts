import type { EventDraft } from "../events/types"
import type { ArtifactCommentRecord, ArtifactVersionRecord } from "../storage/artifacts/types"

/** Tells whoever reads each artifact that its latest version changed. */
export function artifactUpdatedEvents(
  latest: readonly ArtifactVersionRecord[]
): readonly EventDraft[] {
  return latest.map((version) => ({
    type: "artifact.updated",
    payload: {
      artifactId: version.artifactId,
      version: version.version,
      revision: version.revision,
      frozen: version.frozenAt !== undefined,
    },
    // A revision changes once: telling of it again is the same event.
    idempotencyKey: `artifact.updated:${version.artifactId}:${version.revision}`,
  }))
}

/**
 * Tells whoever reads the comment's thread that it changed: the artifact's members, and the guests
 * of `shareGrantId`, the link a guest's thread came through.
 */
export function artifactCommentedEvent(
  comment: Pick<ArtifactCommentRecord, "artifactId" | "id" | "parentId">,
  shareGrantId: string | undefined,
  action: "created" | "edited" | "resolved" | "reopened" | "deleted"
): EventDraft {
  return {
    type: "artifact.commented",
    payload: {
      artifactId: comment.artifactId,
      commentId: comment.id,
      ...(comment.parentId === undefined ? {} : { parentId: comment.parentId }),
      ...(shareGrantId === undefined ? {} : { shareGrantId }),
      action,
    },
  }
}
